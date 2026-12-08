# Architecture & Design Notes

## 1. OAuth Switching State Machine

The plugin models remote Google OAuth switching as a single-flight, time-bounded session (`5 minutes` TTL, `320 seconds` hard process ceiling):

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> AwaitingCode: auth.start (agy models -> Sign in required)
  Idle --> AlreadyLoggedIn: auth.start (agy models -> OK)
  AwaitingCode --> Submitting: auth.submit(loginId, code)
  AwaitingCode --> Idle: auth.cancel / TTL expired
  Submitting --> Succeeded: applyAuthResult detected + live probe verified
  Submitting --> Failed: invalid_grant / network / timeout
  Succeeded --> Idle: Result retained for 120s
  Failed --> Idle: Result retained for 120s
```

### Why a Python ConPTY Helper?

Antigravity CLI (`agy`) presents an interactive TUI for `/logout` and Google OAuth under `SSH_CONNECTION`. Standard non-PTY pipes cannot render the interactive menu or accept Bracketed Paste (`\x1b[200~...\x1b[201~`). `server/pty_login_helper.py` uses Windows ConPTY (`pywinpty`) with wide virtual dimensions (`40 x 1200`) so long OAuth URLs never wrap across lines, and communicates strictly via structured JSON-lines over stdio.

## 2. Safe Idle Session Reloading

After switching accounts while Paseo is configured with `SSH_CONNECTION`, existing `idle` or `error` Antigravity agent processes may still hold the previous account's in-memory session.

The reloader enforces strict safety invariants:

1. Paginates `paseo.agents.list()` for non-archived Antigravity agents (`antigravity` or `antigravity/*`).
2. Strictly skips any agent that is `running`, `initializing`, has pending permissions, or active background work.
3. Re-checks live status via `ref.refresh()` immediately before calling `ref.reload()`.
4. Caps concurrency at `2` with a `25s` per-agent timeout and one safe retry for transient Windows `taskkill` race errors.
5. `closed` conversations require no reload; Paseo launches them with the updated SSH account automatically on the next user turn.

## 3. Troubleshooting Upstream CLI / Paseo Changes

- **TUI anchor drift after `agy` update**: If login or logout times out, run `agy` manually with `SSH_CONNECTION=paseo` in an empty folder and compare prompts against the anchors in `server/pty_login_helper.py` (`Select login method`, `Do you trust the contents of this project?`, `? for shortcuts`, `/logout`).
- **Paseo plugin SDK changes**: Run `npm run typecheck` and inspect `paseo plugin logs antigravity-mobile-auth` to verify RPC and React Native UI component compatibility.
