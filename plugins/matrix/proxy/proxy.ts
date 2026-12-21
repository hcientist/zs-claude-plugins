#!/usr/bin/env bun
/**
 * matrix-rooms proxy: ONE Matrix bot account fanned out to many Claude sessions,
 * one per Matrix room. The Matrix counterpart of plugins/telegram/proxy.
 *
 * It owns the access token and the single /sync loop, gates every event on an
 * allowlist of Matrix IDs, queues inbound messages per room, and exposes the
 * same small HTTP surface the telegram-topics MCP uses (topic == room id):
 *
 *   GET  /poll?topic=ROOM     long-poll ~25s: 204 idle / 200 {content, meta}
 *   POST /send /react /edit /download   (carry topic = room id)
 *   POST /room/create         {name}  -> new unencrypted room in the Space
 *   GET  /rooms               rooms the bot is in (+ queued counts)
 *   GET  /health
 *
 * Lobby commands (from an allowed user, in any room the bot is in):
 *   !new <name>    create a room for a new context, invite the sender
 *   !rooms         list rooms
 *   !ping          liveness check
 *
 * Not yet: spawning a tmux Claude per room (step 3), encryption (rooms are
 * created unencrypted; encrypted events are answered with a notice).
 *
 * Env (from ~/.config/matrix-claude/.env or the real environment):
 *   MATRIX_HOMESERVER, MATRIX_USER_ID, MATRIX_ACCESS_TOKEN,
 *   MATRIX_ALLOWED_USERS (comma-separated MXIDs), MATRIX_PROXY_PORT (8791),
 *   MATRIX_INBOX_DIR (downloads; default ~/.config/matrix-claude/inbox)
 */

import { marked } from 'marked'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { homedir } from 'node:os'

const CONF_DIR = join(homedir(), '.config/matrix-claude')
loadEnvFile(join(CONF_DIR, '.env'))

const HS = must('MATRIX_HOMESERVER').replace(/\/+$/, '')
const ME = must('MATRIX_USER_ID')
const TOKEN = must('MATRIX_ACCESS_TOKEN')
const ALLOWED = new Set(must('MATRIX_ALLOWED_USERS').split(',').map(s => s.trim()).filter(Boolean))
const PORT = Number(process.env.MATRIX_PROXY_PORT ?? 8791)
const INBOX = process.env.MATRIX_INBOX_DIR ?? join(CONF_DIR, 'inbox')
const STATE_FILE = join(CONF_DIR, 'state.json')
const SPACE_NAME = process.env.MATRIX_SPACE_NAME ?? 'Claude'
mkdirSync(INBOX, { recursive: true })

function must(k: string): string {
  const v = process.env[k]
  if (!v) {
    console.error(`matrix-proxy: missing ${k}`)
    process.exit(1)
  }
  return v
}

function loadEnvFile(path: string) {
  if (!existsSync(path)) return
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2]
  }
}

const log = (...a: unknown[]) => console.error(new Date().toISOString(), 'matrix-proxy:', ...a)

// ---------- persistent state ----------
// agent: a LAURA agent folder name under LAURA_DIR (e.g. "@BRAIN", "TANDOOR"); unset = plain room
// mode: "zamua" = telegram-topics behavior (one long resumed conversation, home dir, opus+ultracode,
//       usage-limit failover, crash recovery, nightly restart); "laura" = LAURA agent chain.
//       Unset: "laura" if an agent is bound, else MATRIX_DEFAULT_MODE.
type Mode = 'zamua' | 'laura'
type RoomState = {
  session: string; claude_session_id: string; spawned?: boolean; last_active?: number; agent?: string
  mode?: Mode; fallback_model?: string; fallback_until?: number; expect_live?: boolean; spawned_at?: number
}
type State = { since?: string; space_id?: string; rooms?: Record<string, RoomState> }
let state: State = {}
try {
  state = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
} catch {}
const saveState = () => writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 })

// ---------- Matrix client-server API ----------
let txn = Date.now()
async function mx(method: string, path: string, body?: unknown, raw?: { type: string; data: BodyInit }): Promise<any> {
  const res = await fetch(`${HS}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(raw ? { 'content-type': raw.type } : body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: raw ? raw.data : body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let data: any
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    data = { raw: text }
  }
  if (!res.ok) throw new Error(`${method} ${path.split('?')[0]} -> ${res.status} ${data.errcode ?? ''} ${data.error ?? text}`)
  return data
}
const enc = encodeURIComponent

async function sendEvent(room: string, type: string, content: unknown): Promise<string> {
  const r = await mx('PUT', `/_matrix/client/v3/rooms/${enc(room)}/send/${enc(type)}/${txn++}`, content)
  return r.event_id
}

function textContent(text: string, format?: string): Record<string, unknown> {
  if (format === 'text') return { msgtype: 'm.text', body: text }
  // default: markdown -> HTML (Element renders formatted_body)
  const html = (marked.parse(text, { async: false, gfm: true, breaks: true }) as string).trim()
  return { msgtype: 'm.text', body: text, format: 'org.matrix.custom.html', formatted_body: html }
}

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', json: 'application/json',
  html: 'text/html', csv: 'text/csv', mp4: 'video/mp4', mp3: 'audio/mpeg', zip: 'application/zip',
}

async function uploadFile(room: string, path: string, replyTo?: string): Promise<string> {
  const f = Bun.file(path)
  if (!(await f.exists())) throw new Error(`no such file: ${path}`)
  if (f.size > 50 * 1024 * 1024) throw new Error(`file too large (>50MB): ${path}`)
  const name = basename(path)
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  const type = MIME[ext] ?? f.type ?? 'application/octet-stream'
  const up = await mx('POST', `/_matrix/media/v3/upload?filename=${enc(name)}`, undefined, { type, data: f })
  const msgtype = type.startsWith('image/') ? 'm.image' : type.startsWith('video/') ? 'm.video' : type.startsWith('audio/') ? 'm.audio' : 'm.file'
  return sendEvent(room, 'm.room.message', {
    msgtype, body: name, filename: name, url: up.content_uri, info: { mimetype: type, size: f.size },
    ...(replyTo ? { 'm.relates_to': { 'm.in_reply_to': { event_id: replyTo } } } : {}),
  })
}

async function createRoom(name: string, inviter: string, agent?: string): Promise<string> {
  const space = await ensureSpace(inviter)
  const r = await mx('POST', '/_matrix/client/v3/createRoom', {
    name,
    preset: 'private_chat',
    invite: [...new Set([inviter, ...ALLOWED])],
    // no m.room.encryption in initial_state -> unencrypted (can be added later; never removed)
    power_level_content_override: { users: { [ME]: 100, [inviter]: 100 } },
  })
  const room = r.room_id
  const via = [ME.split(':')[1]]
  await mx('PUT', `/_matrix/client/v3/rooms/${enc(space)}/state/m.space.child/${enc(room)}`, { via, suggested: false })
  await mx('PUT', `/_matrix/client/v3/rooms/${enc(room)}/state/m.space.parent/${enc(space)}`, { via, canonical: true })
  roomNames.set(room, name)
  const rs = roomState(room)
  if (agent) {
    rs.agent = agent
    saveState()
  }
  return room
}

async function ensureSpace(inviter: string): Promise<string> {
  if (state.space_id) return state.space_id
  const r = await mx('POST', '/_matrix/client/v3/createRoom', {
    name: SPACE_NAME,
    topic: 'Claude sessions: one room per context',
    preset: 'private_chat',
    creation_content: { type: 'm.space' },
    invite: [...new Set([inviter, ...ALLOWED])],
    power_level_content_override: { users: { [ME]: 100, [inviter]: 100 }, events_default: 100 },
  })
  state.space_id = r.room_id
  saveState()
  log('created space', r.room_id)
  return r.room_id
}

// ---------- per-room queues + long-poll waiters ----------
type Inbound = { content: string; meta: Record<string, string> }
const queues = new Map<string, Inbound[]>()
const waiters = new Map<string, (m: Inbound | null) => void>()
const roomNames = new Map<string, string>()

function enqueue(room: string, msg: Inbound) {
  const w = waiters.get(room)
  if (w) {
    waiters.delete(room)
    w(msg)
    return
  }
  const q = queues.get(room) ?? []
  q.push(msg)
  queues.set(room, q)
}

function waitFor(room: string, ms: number): Promise<Inbound | null> {
  const q = queues.get(room)
  if (q?.length) return Promise.resolve(q.shift()!)
  waiters.get(room)?.(null) // newer poller wins
  return new Promise(resolve => {
    const t = setTimeout(() => {
      if (waiters.get(room) === done) waiters.delete(room)
      resolve(null)
    }, ms)
    const done = (m: Inbound | null) => {
      clearTimeout(t)
      resolve(m)
    }
    waiters.set(room, done)
  })
}

// ---------- per-room Claude sessions (tmux) ----------
const PLUGIN_DIR = join(import.meta.dir, '..')
const LAUNCHER = join(PLUGIN_DIR, 'scripts/launch-room.sh')
const SPAWN_DIR = process.env.MATRIX_SPAWN_DIR ?? homedir()
const IDLE_REAP_HOURS = Number(process.env.MATRIX_IDLE_REAP_HOURS ?? 6)
const DEFAULT_MODE: Mode = process.env.MATRIX_DEFAULT_MODE?.trim().toLowerCase() === 'laura' ? 'laura' : 'zamua'
// zamua: like TELEGRAM_TOPICS_MODEL - the alias tracks the newest opus; "default" = account default
const ZAMUA_MODEL = (() => {
  const s = (process.env.MATRIX_MODEL ?? 'opus').trim()
  return ['', 'default', 'inherit'].includes(s.toLowerCase()) ? '' : s
})()
const LAURA_MODEL = (process.env.MATRIX_LAURA_MODEL ?? '').trim()
const MODEL_FALLBACK = (process.env.MATRIX_MODEL_FALLBACK ?? 'sonnet').trim()
const FALLBACK_PROBE_MIN = Number(process.env.MATRIX_FALLBACK_PROBE_MINUTES ?? 60)
const ULTRACODE = !['0', 'false', 'no', 'off'].includes((process.env.MATRIX_ULTRACODE ?? '').trim().toLowerCase())
const NIGHTLY_HOUR = process.env.MATRIX_NIGHTLY_RESTART_HOUR === undefined ? 4 : process.env.MATRIX_NIGHTLY_RESTART_HOUR.trim() === '' ? NaN : Number(process.env.MATRIX_NIGHTLY_RESTART_HOUR)
const BASE_SETTINGS = join(PLUGIN_DIR, 'override-settings.json')
const ZAMUA_SETTINGS = join(CONF_DIR, 'zamua-settings.json')
const spawning = new Set<string>()

const modeOf = (r: RoomState): Mode => r.mode ?? (r.agent ? 'laura' : DEFAULT_MODE)
const primaryModel = (r: RoomState) => (modeOf(r) === 'zamua' ? ZAMUA_MODEL : LAURA_MODEL)
const modelFor = (r: RoomState) => r.fallback_model || primaryModel(r)

// zamua sessions get the base settings + ultracode, regenerated per spawn (as telegram does);
// laura sessions keep the committed base file as-is.
function settingsFor(r: RoomState): string {
  if (modeOf(r) !== 'zamua') return BASE_SETTINGS
  try {
    const base = JSON.parse(readFileSync(BASE_SETTINGS, 'utf8'))
    base.ultracode = ULTRACODE
    writeFileSync(ZAMUA_SETTINGS, JSON.stringify(base, null, 2), { mode: 0o600 })
    return ZAMUA_SETTINGS
  } catch (e) {
    log('zamua settings generation failed; using base', e)
    return BASE_SETTINGS
  }
}

const notify = (room: string, body: string) =>
  sendEvent(room, 'm.room.message', { msgtype: 'm.notice', body }).catch(e => log('notice failed', room, e))

function roomState(room: string): RoomState {
  state.rooms ??= {}
  let r = state.rooms[room]
  if (!r) {
    const slug = (roomNames.get(room) || 'room').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'room'
    const tag = room.slice(1, 5).toLowerCase().replace(/[^a-z0-9]/g, 'x')
    r = state.rooms[room] = { session: `mx-${slug}-${tag}`, claude_session_id: crypto.randomUUID() }
    saveState()
  }
  return r
}

async function tmuxHas(session: string): Promise<boolean> {
  const p = Bun.spawn(['tmux', 'has-session', '-t', `=${session}`], { stdout: 'ignore', stderr: 'ignore' })
  return (await p.exited) === 0
}

const spawnDir = (r: RoomState) => (modeOf(r) === 'laura' && r.agent ? join(LAURA_DIR, r.agent) : SPAWN_DIR)

function kickoff(room: string): string {
  const name = roomNames.get(room) || room
  const r = roomState(room)
  if (modeOf(r) === 'laura' && r.agent)
    return (
      `/grounding ${agentHandle(r.agent)} (This chat is bound to the Matrix room "${name}", chat_id ${room}. ` +
      `Send your grounding report there with the matrix reply tool, then end your turn and wait for the user's message.)`
    )
  return (
    `SYSTEM STARTUP NOTICE (not a user message): you are the Claude for the "${name}" Matrix room (${room}). ` +
    `Do NOT greet or send anything yet. Wait for the first real user message - it arrives as a <channel> turn - ` +
    `and respond to THAT via the matrix reply tool. Your working dir is ${SPAWN_DIR}. IMPORTANT: other Claudes ` +
    `may be running concurrently on this same machine, un-sandboxed and possibly in overlapping dirs, so be careful ` +
    `with destructive or global actions and with shared state, and do not assume you are alone.`
  )
}

async function ensureSession(room: string): Promise<void> {
  const r = roomState(room)
  r.last_active = Date.now()
  saveState()
  if (spawning.has(room) || (await tmuxHas(r.session))) return
  spawning.add(room)
  try {
    maybeRevertFallback(room, r)
    const resume = r.spawned ? '1' : ''
    const model = modelFor(r)
    log(`spawning ${r.session} for ${room} [${modeOf(r)}${model ? ', ' + model : ''}]${resume ? ' (resume)' : ''}`)
    const p = Bun.spawn(['bash', LAUNCHER], {
      env: {
        ...process.env,
        MX_SESSION: r.session, MX_SPAWN_DIR: spawnDir(r), MATRIX_ROOM_ID: room,
        MATRIX_PROXY_URL: `http://localhost:${PORT}`, MX_PLUGIN_DIR: PLUGIN_DIR, MX_SETTINGS: settingsFor(r),
        MX_KICKOFF: kickoff(room), MX_CLAUDE_SESSION_ID: r.claude_session_id, MX_RESUME: resume, MX_MODEL: model,
      },
      stdout: 'inherit', stderr: 'inherit',
    })
    if ((await p.exited) !== 0) throw new Error('launcher failed')
    r.spawned = true
    r.expect_live = true
    r.spawned_at = Date.now()
    saveState()
  } catch (e) {
    log('spawn failed', room, e)
  } finally {
    spawning.delete(room)
  }
}

async function killSession(room: string): Promise<boolean> {
  const r = state.rooms?.[room]
  if (r?.expect_live) {
    r.expect_live = false // deliberate stop: the health check must not "recover" it
    saveState()
  }
  // drop the dying MCP's long-poll so nothing queued next is handed to it and lost
  waiters.get(room)?.(null)
  waiters.delete(room)
  if (!r || !(await tmuxHas(r.session))) return false
  await Bun.spawn(['tmux', 'kill-session', '-t', `=${r.session}`]).exited
  log(`stopped ${r.session}`)
  return true
}

// ---------- LAURA agents ----------
const LAURA_DIR = process.env.MATRIX_LAURA_DIR ?? join(homedir(), 'laura')
const agentHandle = (folder: string) => (folder.startsWith('@') ? folder : `@${folder}`)
const handingOff = new Set<string>() // rooms whose /poll is held while a handoff runs

async function paneText(session: string): Promise<string> {
  const p = Bun.spawn(['tmux', 'capture-pane', '-t', session, '-p'], { stdout: 'pipe', stderr: 'ignore' })
  return (await new Response(p.stdout).text()).replace(/\s+/g, '')
}
const isBusy = (t: string) => t.includes('esctointerrupt')

// Wait until the REPL is idle: seen busy (or 20s passed without becoming busy),
// then not-busy for 3 checks in a row. Gives up after maxMs.
async function waitIdle(session: string, maxMs: number): Promise<boolean> {
  const end = Date.now() + maxMs
  let calm = 0
  while (Date.now() < end) {
    if (!(await tmuxHas(session))) return false
    calm = isBusy(await paneText(session)) ? 0 : calm + 1
    if (calm >= 3) return true
    await Bun.sleep(3000)
  }
  return false
}

// Type a slash command into the room's live session, as if the user typed it.
async function typeInto(room: string, text: string): Promise<boolean> {
  const r = state.rooms?.[room]
  if (!r || !(await tmuxHas(r.session))) return false
  await Bun.spawn(['tmux', 'send-keys', '-t', r.session, '-l', text]).exited
  await Bun.sleep(300)
  await Bun.spawn(['tmux', 'send-keys', '-t', r.session, 'Enter']).exited
  return true
}

// End this link of the agent's chain: /handoff, wait for it to land, stop the
// session, and mint a fresh Claude session id so the next spawn is a new chat
// that starts with /grounding. Messages arriving meanwhile stay queued.
async function handoffAndStop(room: string, why: string): Promise<boolean> {
  const r = state.rooms?.[room]
  if (!r?.agent || modeOf(r) !== 'laura' || !(await tmuxHas(r.session)) || handingOff.has(room)) return false
  handingOff.add(room)
  try {
    await waitIdle(r.session, 10 * 60_000)
    log(`handoff ${r.session}: ${why}`)
    await typeInto(room, `/handoff ${why}`)
    await Bun.sleep(5000)
    const done = await waitIdle(r.session, 20 * 60_000)
    if (!done) log(`handoff ${r.session} did not settle; stopping anyway`)
    await killSession(room)
    r.claude_session_id = crypto.randomUUID()
    r.spawned = false
    saveState()
  } finally {
    handingOff.delete(room)
  }
  if (queues.get(room)?.length) void ensureSession(room)
  return true
}

function scaffoldAgent(folder: string, description: string): boolean {
  const dir = join(LAURA_DIR, folder)
  if (existsSync(dir)) return false
  mkdirSync(dir, { recursive: true })
  const h = agentHandle(folder)
  const today = new Date().toISOString().slice(0, 10)
  writeFileSync(join(dir, 'CLAUDE.md'), `# ${h}

# ${description}

You are **${h}**. *(fill in as the project develops)*

## Standing exceptions to the fences

*(None yet. Paths outside this folder that this agent may read and write go here, one per line, on the user's ok.)*

## Working rules

*(Rules the user has said yes to: one line each, imperative, no dates, no quotes, no stories. Rare; empty until then.)*

## Letter to Future Self

*(Yours alone. It carries the tone of the collaboration, and anything your next instance needs that the other docs don't hold. No lessons or failure stories; a core lesson goes in working rules, with the user's ok. Write it at your first \`/savepoint\`; rewrite it whole past about 500 words.)*
`)
  writeFileSync(join(dir, 'SAVEPOINT.md'), `# ${h}

# SAVEPOINT

${today}. Created from Matrix with \`!new\`; no work yet.

## Where things stand

- Fresh start.

## Docs in play

- \`CLAUDE.md\`: identity
`)
  writeFileSync(join(dir, 'TODO.md'), `# ${h}

# TODO

## Loose ends

## Current

1. Interview the user in the first session to learn what they need.

## Someday
`)
  const list = join(LAURA_DIR, '@BRAIN/AGENT-LIST.md')
  if (existsSync(list)) writeFileSync(list, readFileSync(list, 'utf8').replace(/\n*$/, '\n') + `| ${h} | \`${folder}/\` | ${description} |\n`)
  return true
}

const agentFolder = (name: string) => name.toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)

// ms of the session's last terminal output (tmux window_activity), or 0
async function paneActivityMs(session: string): Promise<number> {
  const p = Bun.spawn(['tmux', 'display-message', '-p', '-t', `${session}:`, '#{window_activity}'], { stdout: 'pipe', stderr: 'ignore' })
  const secs = Number((await new Response(p.stdout).text()).trim())
  return (await p.exited) === 0 && secs > 0 ? secs * 1000 : 0
}

// Idle reaper. zamua: idle = latest of message/spawn/pane output (a Claude busy on a
// long task keeps redrawing, so it isn't reaped); stop and --resume later.
// laura: /handoff, then stop; the next message starts the next chat.
setInterval(async () => {
  if (!(IDLE_REAP_HOURS > 0)) return
  for (const [room, r] of Object.entries(state.rooms ?? {})) {
    if (queues.get(room)?.length || spawning.has(room) || !(await tmuxHas(r.session))) continue
    const last = Math.max(r.last_active ?? 0, r.spawned_at ?? 0, modeOf(r) === 'zamua' ? await paneActivityMs(r.session) : 0)
    if (!last || Date.now() - last < IDLE_REAP_HOURS * 3600_000) continue
    if (modeOf(r) === 'laura' && r.agent) {
      if (await handoffAndStop(room, `(sent by the Matrix proxy: idle ${IDLE_REAP_HOURS}h; the user is away)`)) log(`reaped idle ${r.session} after handoff`)
    } else if (await killSession(room)) log(`reaped idle ${r.session}; will --resume on next message`)
  }
}, 5 * 60_000)

// ---------- usage-limit failover (both modes; reported by hooks/rate-limit-failover.py) ----------
function maybeRevertFallback(room: string, r: RoomState) {
  if (!r.fallback_model || (r.fallback_until && Date.now() < r.fallback_until)) return
  log(`${r.session}: retry window elapsed, reverting ${r.fallback_model} -> ${primaryModel(r) || '(account default)'}`)
  r.fallback_model = undefined
  r.fallback_until = undefined
  saveState()
  void notify(room, `✅ Usage window elapsed - back on ${primaryModel(r) || 'the default model'} for this room.`)
}

async function handleRateLimit(b: any) {
  const room = String(b.topic ?? '')
  const r = state.rooms?.[room]
  if (!r) return { ok: false, reason: 'unknown room' }
  if (!MODEL_FALLBACK) return { ok: false, reason: 'no fallback configured' }
  if (r.fallback_model) return { ok: true, already: r.fallback_model }
  const resetAt = Number(b.reset_at)
  const until = Number.isFinite(resetAt) && resetAt * 1000 > Date.now() ? resetAt * 1000 : Date.now() + FALLBACK_PROBE_MIN * 60_000
  const primary = primaryModel(r) || 'the default model'
  r.fallback_model = MODEL_FALLBACK
  r.fallback_until = until
  saveState()
  log(`${r.session}: usage limit, failing over ${primary} -> ${MODEL_FALLBACK} until ${new Date(until).toISOString()}`)
  void notify(room, `⚠️ Hit the usage limit on ${primary} - resuming this conversation on ${MODEL_FALLBACK}. Will retry ${primary} after ${new Date(until).toLocaleTimeString()}.`)
  await killSession(room)
  enqueue(room, {
    content:
      `SYSTEM NOTICE (not a user message): your previous turn failed because the ${primary} usage limit was reached, ` +
      `so this session has been restarted on ${MODEL_FALLBACK} with your full conversation intact. Continue where you left off: ` +
      `answer the user's most recent message now. Mention the model switch only if it affects the answer.`,
    meta: { chat_id: room, failover: '1', model: MODEL_FALLBACK, ts: new Date().toISOString() },
  })
  // the stopped session resumes the same Claude session id on the fallback model
  void ensureSession(room)
  return { ok: true, model: MODEL_FALLBACK }
}

async function handleTurnFailed(b: any) {
  const room = String(b.topic ?? '')
  const err = String(b.error ?? 'unknown').slice(0, 40)
  const overloaded = /overload/i.test(err) || /529/.test(String(b.details ?? ''))
  await notify(room, overloaded
    ? '⚠️ My last turn failed: Anthropic is overloaded (529) - server-side, usually temporary (status.claude.com). Your last message may be unanswered - resend it or say "continue".'
    : `⚠️ My last turn failed with an API error (${err}). Your last message may be unanswered - resend it or say "continue".`)
  return { ok: true }
}

// ---------- health check: a session that died without being stopped is respawned ----------
const health = new Map<string, { attempts: number; at: number }>()
setInterval(async () => {
  for (const [room, r] of Object.entries(state.rooms ?? {})) {
    if (!r.expect_live || spawning.has(room) || handingOff.has(room)) continue
    if (await tmuxHas(r.session)) { health.delete(room); continue }
    if (r.spawned_at && Date.now() - r.spawned_at < 60_000) continue // still booting
    const h = health.get(room) ?? { attempts: 0, at: 0 }
    if (Date.now() - h.at < 30_000) continue
    if (h.attempts >= 3) {
      if (h.attempts === 3) log(`WARNING: ${r.session} failed to auto-recover after 3 attempts`)
      health.set(room, { ...h, attempts: 4 })
      continue
    }
    health.set(room, { attempts: h.attempts + 1, at: Date.now() })
    log(`health check: ${r.session} died unexpectedly; recovering (attempt ${h.attempts + 1}/3)`)
    r.expect_live = false
    void ensureSession(room)
    void notify(room, "⚠️ This room's session crashed unexpectedly and has been auto-recovered. If your last message went unanswered, please resend it.")
  }
}, 30_000)

// ---------- nightly restart (zamua rooms): stop live sessions; next message --resumes ----------
if (Number.isInteger(NIGHTLY_HOUR) && NIGHTLY_HOUR >= 0 && NIGHTLY_HOUR <= 23) {
  let lastDay = ''
  setInterval(async () => {
    const now = new Date()
    const day = now.toDateString()
    if (now.getHours() !== NIGHTLY_HOUR || lastDay === day) return
    lastDay = day
    let killed = 0
    for (const [room, r] of Object.entries(state.rooms ?? {})) {
      if (r.fallback_model) { r.fallback_model = undefined; r.fallback_until = undefined }
      if (modeOf(r) === 'zamua' && (await killSession(room))) killed++
    }
    saveState()
    log(`nightly restart: ${killed} zamua session(s) stopped, failovers cleared`)
  }, 60_000)
}

// mxc id handed to Claude as attachment_file_id
const attachments = new Map<string, { mxc: string; name: string }>()

// ---------- inbound ----------
async function handleEvent(room: string, ev: any) {
  if (ev.sender === ME) return
  if (!ALLOWED.has(ev.sender)) return // silent: kids and everyone else on the server
  if (ev.type === 'm.room.encrypted') {
    await sendEvent(room, 'm.room.message', { msgtype: 'm.notice', body: "This room is encrypted and I can't read it yet. Use !new <name> to make an unencrypted room." }).catch(() => {})
    return
  }
  if (ev.type !== 'm.room.message') return
  const c = ev.content ?? {}
  const rel = c['m.relates_to'] ?? {}
  const edited = rel.rel_type === 'm.replace'
  const body: string = (edited ? c['m.new_content']?.body : c.body) ?? ''

  const cmd = body.trim().match(/^!(\w+)\s*(.*)$/s)
  if (cmd && !edited) {
    const [, name, arg] = cmd
    if (name === 'ping') return void sendEvent(room, 'm.room.message', { msgtype: 'm.notice', body: 'pong' })
    const notice = (body: string) => sendEvent(room, 'm.room.message', { msgtype: 'm.notice', body })
    if (['new', 'plain', 'zamua', 'laura'].includes(name)) {
      const title = arg.trim()
      if (!title) return void notice(`usage: !${name} <name>`)
      // !new follows MATRIX_DEFAULT_MODE; !zamua/!plain and !laura pick explicitly
      const mode: Mode = name === 'laura' ? 'laura' : name === 'new' ? DEFAULT_MODE : 'zamua'
      try {
        const agent = mode === 'laura' ? agentFolder(title) : undefined
        const made = agent ? scaffoldAgent(agent, title) : false
        const id = await createRoom(title, ev.sender, agent)
        roomState(id).mode = mode
        saveState()
        await notice(`created room "${title}" in ${mode} mode${agent ? ` for agent @${agent}${made ? ' (new folder ~/laura/' + agent + ')' : ' (existing folder)'}` : ''}; check your invites`)
      } catch (e) {
        await notice(`!${name} failed: ${e}`)
      }
      return
    }
    if (name === 'mode') {
      const r = roomState(room)
      const want = arg.trim().toLowerCase()
      if (want !== 'zamua' && want !== 'laura') return void notice(`this room is in ${modeOf(r)} mode. usage: !mode zamua|laura`)
      if (want === modeOf(r)) return void notice(`already in ${want} mode`)
      if (modeOf(r) === 'laura' && (await tmuxHas(r.session))) {
        await notice('handing off the LAURA chat first...')
        await handoffAndStop(room, '(sent by the Matrix proxy: the room is switching to zamua mode)')
      } else await killSession(room)
      if (want === 'laura' && !r.agent) {
        r.agent = agentFolder(roomNames.get(room) || 'room')
        scaffoldAgent(r.agent, roomNames.get(room) || r.agent)
      }
      r.mode = want
      r.claude_session_id = crypto.randomUUID() // a different cwd/kind of chat: start fresh
      r.spawned = false
      r.fallback_model = undefined
      saveState()
      return void notice(`switched to ${want} mode${want === 'laura' ? ` (agent ${agentHandle(r.agent!)})` : ''}; your next message starts a fresh session`)
    }
    if (name === 'sleep' || name === 'handoff') {
      const r = state.rooms?.[room]
      if (r?.agent && modeOf(r) === 'laura') {
        await notice('Running /handoff, then stopping. Your next message starts the next chat with /grounding.')
        const ok = await handoffAndStop(room, arg.trim() || '(sent from Matrix; the user may not wait for the report)')
        return void notice(ok ? `@${r.agent.replace(/^@/, '')} handed off and stopped.` : 'no Claude running for this room')
      }
      if (name === 'handoff') return void notice('this room is in zamua mode; use !sleep')
      const stopped = await killSession(room)
      return void notice(stopped ? 'Claude for this room stopped; your next message wakes it (with its history).' : 'no Claude running for this room')
    }
    if (['savepoint', 'todo', 'doc-sweep', 'create-agent'].includes(name)) {
      const r = state.rooms?.[room]
      if (!r?.agent || modeOf(r) !== 'laura') return void notice('this room is in zamua mode (LAURA commands need !mode laura)')
      if (!(await tmuxHas(r.session))) {
        await notice(`waking @${r.agent.replace(/^@/, '')} first...`)
        await ensureSession(room)
        await Bun.sleep(8000)
      }
      await waitIdle(r.session, 10 * 60_000)
      const ok = await typeInto(room, `/${name}${arg.trim() ? ' ' + arg.trim() : ''} (reply in the Matrix room, chat_id ${room})`)
      if (!ok) await notice('could not reach the session')
      return
    }
    if (name === 'status') {
      const r = state.rooms?.[room]
      const live = r ? await tmuxHas(r.session) : false
      const model = r ? modelFor(r) || 'account default' : ''
      return void notice(r
        ? `${modeOf(r)} mode${modeOf(r) === 'laura' && r.agent ? `, agent ${agentHandle(r.agent)}` : ''}, model ${model}${r.fallback_model ? ' (usage-limit fallback)' : ''}; session ${r.session}: ${live ? 'running' : 'asleep'}; claude session ${r.claude_session_id}`
        : `no Claude yet for this room (${DEFAULT_MODE} mode); say something to start one`)
    }
    if (name === 'help')
      return void notice(
        `!new <name>  new room (${DEFAULT_MODE} mode, the default)\n!zamua <name>  new room, telegram-style\n!laura <name>  new room + LAURA agent\n` +
        '!mode zamua|laura  switch this room\n!status  !sleep  !rooms  !ping\n' +
        'laura rooms: !handoff [note]  !savepoint  !todo <item>  !doc-sweep  !create-agent')
    if (name === 'rooms') {
      const lines = [...roomNames].map(([id, n]) => `• ${n || '(unnamed)'}: ${id}${queues.get(id)?.length ? ` (${queues.get(id)!.length} queued)` : ''}`)
      return void sendEvent(room, 'm.room.message', { msgtype: 'm.notice', body: lines.join('\n') || 'no rooms' })
    }
  }

  const meta: Record<string, string> = {
    chat_id: room,
    message_id: ev.event_id,
    user: ev.sender,
    user_id: ev.sender,
    ts: new Date(ev.origin_server_ts).toISOString(),
  }
  if (roomNames.get(room)) meta.room_name = roomNames.get(room)!
  if (edited) meta.edits = rel.event_id
  if (rel['m.in_reply_to']?.event_id) meta.in_reply_to = rel['m.in_reply_to'].event_id
  let content = body
  if (['m.image', 'm.file', 'm.video', 'm.audio'].includes(c.msgtype) && c.url) {
    const fid = ev.event_id
    attachments.set(fid, { mxc: c.url, name: c.filename ?? c.body ?? 'file' })
    meta.attachment_file_id = fid
    meta.attachment_name = c.filename ?? c.body ?? ''
    if (c.info?.mimetype) meta.attachment_mime = c.info.mimetype
    content = c.filename && c.body !== c.filename ? c.body : `(${c.msgtype.slice(2)} attached)`
  }
  // strip reply fallback quote lines
  content = content.replace(/^(> .*\n)+\n/, '')
  enqueue(room, { content, meta })
  log(`queued ${ev.event_id} for ${room}`)
  if (room !== state.space_id) void ensureSession(room)
}

async function syncLoop() {
  const filter = enc(JSON.stringify({
    room: {
      timeline: { limit: 50, types: ['m.room.message', 'm.room.encrypted', 'm.room.name', 'm.room.member'] },
      state: { types: ['m.room.name', 'm.room.member'], lazy_load_members: true },
      ephemeral: { not_types: ['*'] },
      account_data: { not_types: ['*'] },
    },
    presence: { not_types: ['*'] },
  }))
  let backoff = 1000
  if (!state.since) {
    // first run: skip history, just learn where "now" is
    const r = await mx('GET', `/_matrix/client/v3/sync?filter=${filter}&timeout=0`)
    state.since = r.next_batch
    for (const [id, j] of Object.entries<any>(r.rooms?.join ?? {})) noteName(id, j)
    saveState()
  }
  while (true) {
    try {
      const r = await mx('GET', `/_matrix/client/v3/sync?filter=${filter}&timeout=30000&since=${enc(state.since!)}`)
      for (const [room, inv] of Object.entries<any>(r.rooms?.invite ?? {})) {
        const inviter = inv.invite_state?.events?.find((e: any) => e.type === 'm.room.member' && e.state_key === ME)?.sender
        if (inviter && ALLOWED.has(inviter)) {
          await mx('POST', `/_matrix/client/v3/join/${enc(room)}`, {}).catch(e => log('join failed', e))
          log('joined', room, 'invited by', inviter)
        } else {
          await mx('POST', `/_matrix/client/v3/rooms/${enc(room)}/leave`, {}).catch(() => {})
          log('declined invite to', room, 'from', inviter)
        }
      }
      for (const [room, j] of Object.entries<any>(r.rooms?.join ?? {})) {
        noteName(room, j)
        for (const ev of j.timeline?.events ?? []) await handleEvent(room, ev).catch(e => log('event error', e))
      }
      for (const room of Object.keys(r.rooms?.leave ?? {})) roomNames.delete(room)
      state.since = r.next_batch
      saveState()
      backoff = 1000
    } catch (e) {
      log('sync error', e, `retry in ${backoff}ms`)
      await Bun.sleep(backoff)
      backoff = Math.min(backoff * 2, 60000)
    }
  }
}

function noteName(room: string, j: any) {
  const evs = [...(j.state?.events ?? []), ...(j.timeline?.events ?? [])]
  const n = evs.filter((e: any) => e.type === 'm.room.name').pop()
  if (n) roomNames.set(room, n.content?.name ?? '')
  else if (!roomNames.has(room)) roomNames.set(room, '')
}

async function loadRoomNames() {
  const r = await mx('GET', '/_matrix/client/v3/joined_rooms')
  for (const id of r.joined_rooms ?? []) {
    const n = await mx('GET', `/_matrix/client/v3/rooms/${enc(id)}/state/m.room.name/`).catch(() => ({}))
    roomNames.set(id, n.name ?? '')
  }
}

// ---------- HTTP surface ----------
const json = (d: unknown, status = 200) => Response.json(d, { status })

Bun.serve({
  hostname: '127.0.0.1',
  port: PORT,
  idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url)
    try {
      if (req.method === 'GET' && url.pathname === '/health')
        return json({ ok: true, user: ME, rooms: roomNames.size, space: state.space_id ?? null, port: PORT })
      if (req.method === 'GET' && url.pathname === '/rooms')
        return json([...roomNames].map(([id, name]) => ({ id, name, queued: queues.get(id)?.length ?? 0 })))
      if (req.method === 'GET' && url.pathname === '/poll') {
        const room = url.searchParams.get('topic') ?? ''
        if (!room) return json({ error: 'topic required' }, 400)
        if (handingOff.has(room)) {
          await Bun.sleep(20000) // hold new messages for the next link of the chain
          return new Response(null, { status: 204 })
        }
        const m = await waitFor(room, 25000)
        if (!m) return new Response(null, { status: 204 })
        if (handingOff.has(room)) {
          queues.set(room, [m, ...(queues.get(room) ?? [])])
          return new Response(null, { status: 204 })
        }
        mx('POST', `/_matrix/client/v3/rooms/${enc(room)}/receipt/m.read/${enc(m.meta.message_id)}`, {}).catch(() => {})
        return json(m)
      }
      if (req.method !== 'POST') return json({ error: 'not found' }, 404)
      const b: any = await req.json()
      const room = String(b.chat_id ?? b.topic ?? '')
      switch (url.pathname) {
        case '/send': {
          if (b.topic && b.chat_id && b.topic !== b.chat_id) return json({ error: `this session serves ${b.topic}, not ${b.chat_id}` }, 403)
          const ids: string[] = []
          if (b.text) {
            const content = textContent(String(b.text), b.format)
            if (b.reply_to) content['m.relates_to'] = { 'm.in_reply_to': { event_id: b.reply_to } }
            ids.push(await sendEvent(room, 'm.room.message', content))
          }
          for (const f of b.files ?? []) ids.push(await uploadFile(room, f, b.text ? undefined : b.reply_to))
          return json({ message_ids: ids })
        }
        case '/react': {
          await sendEvent(room, 'm.reaction', { 'm.relates_to': { rel_type: 'm.annotation', event_id: b.message_id, key: b.emoji } })
          return json({ ok: true })
        }
        case '/edit': {
          const nc = textContent(String(b.text), b.format)
          const id = await sendEvent(room, 'm.room.message', {
            ...nc, body: `* ${nc.body}`,
            ...(nc.formatted_body ? { formatted_body: `* ${nc.formatted_body}` } : {}),
            'm.new_content': nc,
            'm.relates_to': { rel_type: 'm.replace', event_id: b.message_id },
          })
          return json({ message_id: b.message_id, edit_event_id: id })
        }
        case '/download': {
          const a = attachments.get(String(b.file_id))
          if (!a) return json({ error: 'unknown file_id (attachments are only remembered since the proxy started)' }, 404)
          const [, server, mid] = a.mxc.match(/^mxc:\/\/([^/]+)\/(.+)$/) ?? []
          const res = await fetch(`${HS}/_matrix/client/v1/media/download/${enc(server)}/${enc(mid)}`, { headers: { authorization: `Bearer ${TOKEN}` } })
          if (!res.ok) throw new Error(`media download ${res.status}`)
          const safe = a.name.replace(/[^\w.\-]+/g, '_').slice(-80) || 'file'
          const path = join(INBOX, `${Date.now()}-${safe}`)
          await Bun.write(path, res)
          return json({ path })
        }
        case '/rate-limit':
          return json(await handleRateLimit(b))
        case '/turn-failed':
          return json(await handleTurnFailed(b))
        case '/room/create': {
          // agent: true -> also scaffold a LAURA agent named after the room; a string -> bind that folder
          const agent = b.agent === true ? agentFolder(String(b.name)) : typeof b.agent === 'string' && b.agent ? b.agent : undefined
          if (agent && !existsSync(join(LAURA_DIR, agent))) scaffoldAgent(agent, String(b.name))
          const id = await createRoom(String(b.name), [...ALLOWED][0], agent)
          roomState(id).mode = agent ? 'laura' : 'zamua'
          saveState()
          return json({ room_id: id, name: b.name, agent: agent ?? null })
        }
      }
      return json({ error: 'not found' }, 404)
    } catch (e) {
      log(url.pathname, 'error', e)
      return json({ error: String(e instanceof Error ? e.message : e) }, 500)
    }
  },
})

// At boot the homeserver may not be up yet (k3s starts after us): wait for it
// instead of exiting, so systemd's restart limit never gives up on the proxy.
let who: any
for (let delay = 2000; ; delay = Math.min(delay * 2, 60_000)) {
  try {
    who = await mx('GET', '/_matrix/client/v3/account/whoami')
    break
  } catch (e) {
    if (/-> 401|-> 403/.test(String(e))) {
      log('access token rejected', e)
      process.exit(1)
    }
    log('homeserver not ready:', String(e), `retry in ${delay}ms`)
    await Bun.sleep(delay)
  }
}
if (who.user_id !== ME) {
  log(`token belongs to ${who.user_id}, expected ${ME}`)
  process.exit(1)
}
await loadRoomNames().catch(e => log('room names', e))
log(`up as ${ME} on 127.0.0.1:${PORT}; allowed: ${[...ALLOWED].join(', ')}; ${roomNames.size} rooms`)
void syncLoop()
