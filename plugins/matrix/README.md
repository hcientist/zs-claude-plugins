# matrix-rooms

A Matrix channel for Claude Code: one bot account multiplexed across many
Claude sessions, one per Matrix room. The Matrix counterpart of `../telegram`,
built so the operator can talk to their Claudes on their own (non-federated)
homeserver, where strangers can't reach the bot.

```
Element ── Matrix homeserver ── proxy/proxy.ts (one /sync loop, allowlist, 127.0.0.1:8791)
                                   ├─ per-room queue + GET /poll?topic=<room>
                                   ├─ POST /send /react /edit /download /room/create
                                   └─ ensureSession(): scripts/launch-room.sh -> tmux mx-<slug>-<tag>
                                                         claude --plugin-dir <this> \
                                                           --dangerously-load-development-channels=plugin:matrix@inline
server.ts (MCP, one per session) ── long-polls the proxy, injects <channel source="plugin:matrix:matrix"> turns
```

- **Access**: `MATRIX_ALLOWED_USERS` (comma-separated MXIDs). Everyone else is
  ignored silently, and room invites from them are declined.
- **Modes** (per room; `MATRIX_DEFAULT_MODE`, default `zamua`):
  - `zamua`: behaves like the telegram-topics plugin. One long conversation per
    room, `--resume`d across restarts, run from `MATRIX_SPAWN_DIR` (home), on
    `MATRIX_MODEL` (default `opus`) with `ultracode`, stopped after
    `MATRIX_IDLE_REAP_HOURS` of pane inactivity and at the nightly restart
    (`MATRIX_NIGHTLY_RESTART_HOUR`, default 4).
  - `laura`: the room is a [LAURA](https://github.com/mathgrrl/LAURA-agents)
    agent in `MATRIX_LAURA_DIR` (default `~/laura`). Each chat starts with
    `/grounding @NAME`, and the proxy runs `/handoff` before stopping it, so
    the next chat starts fresh from the agent's docs.
  - Both: a usage-limit stall (StopFailure hook) resumes the room on
    `MATRIX_MODEL_FALLBACK` (default `sonnet`) until the limit resets; other API
    errors post a notice; a session that dies without being stopped is
    respawned (up to 3 tries).
- **Rooms**: `!new <name>` creates an unencrypted room inside a private Space
  ("Claude") and invites the allowed users. Encrypted rooms aren't supported yet.
- **Commands**: `!new`, `!zamua`, `!laura`, `!mode zamua|laura`, `!status`, `!sleep`, `!rooms`, `!ping`, `!help`; in laura rooms also `!handoff`, `!savepoint`, `!todo`, `!doc-sweep`, `!create-agent`.
- **Sessions**: spawned on a room's first message.
- **Reply guard**: `hooks/stop-reply-guard.py` (Stop hook via
  `override-settings.json`) nudges a turn that never called `reply`.

## Setup

1. Make a bot account and an access token. On ESS/MAS:
   `mas-cli manage register-user claude` then
   `mas-cli manage issue-compatibility-token claude CLAUDEBOT`.
2. `~/.config/matrix-claude/.env` (mode 600):
   ```
   MATRIX_HOMESERVER=https://matrix.example.org
   MATRIX_USER_ID=@claude:example.org
   MATRIX_ACCESS_TOKEN=mct_...
   MATRIX_ALLOWED_USERS=@you:example.org
   ```
   Optional: `MATRIX_PROXY_PORT`, `MATRIX_SPAWN_DIR`, `MATRIX_IDLE_REAP_HOURS`,
   `MATRIX_DEFAULT_MODE`, `MATRIX_MODEL`, `MATRIX_MODEL_FALLBACK`,
   `MATRIX_FALLBACK_PROBE_MINUTES`, `MATRIX_ULTRACODE`, `MATRIX_NIGHTLY_RESTART_HOUR`,
   `MATRIX_LAURA_DIR`, `MATRIX_LAURA_MODEL`, `MATRIX_SPACE_NAME`.
3. Run `bun proxy.ts` in `proxy/` (a systemd user unit with `KillMode=process`
   so a restart never kills the room sessions), then invite the bot to a room
   or send `!new <name>` to it.
