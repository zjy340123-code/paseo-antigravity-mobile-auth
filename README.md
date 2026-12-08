# Antigravity Mobile Auth (`antigravity-mobile-auth`)

![Antigravity Mobile Auth Banner](docs/images/banner.svg)

[![CI](https://github.com/zjy340123-code/paseo-antigravity-mobile-auth/actions/workflows/ci.yml/badge.svg)](https://github.com/zjy340123-code/paseo-antigravity-mobile-auth/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Paseo Plugin](https://img.shields.io/badge/Paseo-%3E%3D0.17.6-6366f1.svg)](https://paseo.sh)
[![Platform](https://img.shields.io/badge/Platform-Windows%20Host%20%2B%20Mobile%20%2F%20Desktop%20Client-0ea5e9.svg)](#prerequisites)

[中文文档 (README.zh-CN.md)](README.zh-CN.md)

A **Paseo** plugin that enables **mobile and desktop users** to switch Google Antigravity CLI (`agy`) accounts via the official Remote SSH OAuth flow, automatically reload idle Antigravity agent sessions so existing conversations pick up the new account quota without restarting Paseo, and view masked multi-account quota summaries — with **zero credential tampering**.

---

## Why This Plugin?

When running Antigravity CLI (`agy`) on a Windows host through Paseo and accessing it remotely from a phone:

- Desktop browser OAuth callbacks cannot be completed on a phone without switching to Remote SSH OAuth mode (`SSH_CONNECTION`).
- Manually opening a terminal to run `/logout`, copy the Google OAuth URL, paste the authorization code back, and reload existing idle sessions is tedious on mobile screens.
- Directly copying or editing OS keyring entries or OAuth token files is fragile and unsafe.

`antigravity-mobile-auth` wraps the **official `agy` CLI interactive workflow** inside an isolated Windows ConPTY helper and exposes a clean, mobile-friendly React Native UI inside Paseo.

---

## Key Features

- **Official Remote SSH OAuth Flow**: Drives `agy` under `SSH_CONNECTION=paseo` via a lightweight Python ConPTY helper (`pywinpty`) to retrieve the official `https://accounts.google.com/o/oauth2/...` authorization URL and submit the authorization code (or full callback URL).
- **One-Tap Sign-Out & Account Switching**: Runs interactive `/logout` inside ConPTY and verifies logged-out state with a live `agy models` probe before allowing re-login.
- **Safe Idle Session Reloading**: After switching accounts, automatically calls Paseo's native `agent.reload()` API on `idle` and `error` Antigravity conversations (with concurrency limiting and timeouts) while strictly skipping `running`, `initializing`, or permission-blocked sessions so active work is never interrupted.
- **Live Quota Parsing**: Supports both `agy usage --json` (Antigravity CLI `1.5.22+`) and fallback `agy -p /usage` parsing.
- **Optional Multi-Account Quota Snapshot Integration**: Optionally reads an external JSON quota snapshot and triggers a local dashboard refresh over loopback TCP (`127.0.0.1`), degrading gracefully when not configured.
- **Privacy-First Display**: Masks all email addresses before returning them to the client (`abcd***ef@domain.com`) and redacts email strings from error messages.

---

## Security & Privacy Guarantees

This plugin strictly adheres to a **zero credential tampering** boundary:

- Never reads, copies, caches, exports, or modifies Windows Credential Manager / OS keyring entries.
- Never touches OAuth refresh/access token files or IDE `state.vscdb` databases.
- Validates that every extracted OAuth link matches `https://accounts.google.com/o/oauth2/...`.
- Runs `agy` in a dedicated isolated working directory (`authCwd`) so log scanning never mixes with user project workspaces.

---

## Architecture

```mermaid
flowchart LR
  Mobile["Paseo Mobile / Desktop UI<br/>(client/auth-screen.tsx)"]
  Server["Paseo Plugin Server<br/>(server/auth-flow.ts)"]
  Config["Runtime Config Resolver<br/>(server/config.ts)"]
  Helper["Python ConPTY Helper<br/>(server/pty_login_helper.py)"]
  Agy["Official Antigravity CLI<br/>(agy.exe under SSH_CONNECTION)"]
  PaseoAPI["Paseo Agents API<br/>(agents.list / ref.reload)"]

  Mobile <-->|"Typed Zod RPC (shared/contracts.ts)"| Server
  Server --> Config
  Server <-->|"JSON-lines over stdio"| Helper
  Helper <-->|"Windows ConPTY (pywinpty)"| Agy
  Server -->|"Live probe: agy models / agy usage --json"| Agy
  Server -->|"Reload idle/error agents only"| PaseoAPI
```

---

## Prerequisites

- **Host OS**: Windows 10/11 (ConPTY support via `pywinpty`)
- **Paseo**: `>= 0.17.6`
- **Antigravity CLI**: `agy` installed on the Windows host
- **Python**: Python `3.10+` with `pywinpty` installed:
  ```powershell
  pip install -r requirements.txt
  ```

---

## Installation

1. Clone this repository to your local machine:
   ```powershell
   git clone https://github.com/zjy340123-code/paseo-antigravity-mobile-auth.git antigravity-mobile-auth
   cd antigravity-mobile-auth
   ```

2. Install Node.js dev dependencies (for type-checking / development) and Python ConPTY dependency:
   ```powershell
   npm install
   pip install -r requirements.txt
   ```

3. Register the plugin directory in your Paseo configuration (`~/.paseo/config.json`):
   ```json
   {
     "plugins": {
       "antigravity-mobile-auth": {
         "source": "directory",
         "path": "C:\\path\\to\\antigravity-mobile-auth",
         "enabled": true
       }
     }
   }
   ```

4. Ensure Paseo runs the Antigravity provider in SSH OAuth mode so sessions share the same authentication channel:
   ```json
   {
     "agents": {
       "providers": {
         "antigravity": {
           "env": {
             "SSH_CONNECTION": "paseo"
           }
         }
       }
     }
   }
   ```

5. Reload Paseo plugins:
   ```powershell
   paseo plugin reload antigravity-mobile-auth
   ```

---

## Configuration

Runtime paths are resolved in the following priority order:

1. **Environment variables**
2. **Optional `local.config.json`** in the plugin root directory (ignored by Git; see [`local.config.example.json`](local.config.example.json))
3. **Automatic detection & cross-machine defaults** (`PATH` lookup, `os.tmpdir()`, `~/.paseo/config.json`, `~/.gemini/antigravity-cli/log`)

| Option (`local.config.json`) | Environment Variable | Required | Default / Fallback |
| --- | --- | --- | --- |
| `agyExe` | `AGY_MOBILE_AUTH_AGY_EXE` (or `AGY_EXE`) | No | Auto-detect `agy.exe` in `PATH` or `%LOCALAPPDATA%` |
| `pythonExe` | `AGY_MOBILE_AUTH_PYTHON_EXE` | No | Auto-detect `python.exe` in `PATH` |
| `agyTempDir` | `AGY_MOBILE_AUTH_TEMP_DIR` | No | `<os.tmpdir()>/antigravity-mobile-auth` |
| `authCwd` | `AGY_MOBILE_AUTH_CWD` | No | `<agyTempDir>/agy-mobile-auth-cwd` |
| `ptyHelperScript` | `AGY_MOBILE_AUTH_PTY_HELPER` | No | `<pluginRoot>/server/pty_login_helper.py` |
| `cliLogDir` | `AGY_MOBILE_AUTH_CLI_LOG_DIR` | No | `~/.gemini/antigravity-cli/log` |
| `paseoConfigPath` | `AGY_MOBILE_AUTH_PASEO_CONFIG` | No | `~/.paseo/config.json` |
| `snapshotPath` | `AGY_MOBILE_AUTH_SNAPSHOT_PATH` | Optional | `null` (disables external snapshot card) |
| `desktopPortPath` | `AGY_MOBILE_AUTH_DESKTOP_PORT_PATH` | Optional | `null` (disables desktop dashboard refresh) |

To customize paths on a specific host without modifying tracked files:

```powershell
Copy-Item local.config.example.json local.config.json
# Edit local.config.json with your host paths
```

---

## RPC Contracts

Defined in [`shared/contracts.ts`](shared/contracts.ts) with strict Zod validation:

| RPC | Purpose |
| --- | --- |
| `auth.status` | Probes `agy models` (optional live probe), reads masked SSH account, active/idle agent counts, login job state, and optional quota snapshot |
| `auth.start` | Launches ConPTY login flow and returns a 5-minute Google OAuth URL |
| `auth.submit` | Submits an authorization code or callback URL, verifies persistence, fetches live usage, and auto-reloads idle Antigravity sessions |
| `auth.cancel` | Cancels an active OAuth session and terminates its ConPTY process tree |
| `auth.logout` | Runs interactive `/logout` via ConPTY and verifies logged-out state via `agy models` |
| `auth.reload_idle_agents` | Manually reloads all `idle` / `error` Antigravity sessions while safely skipping busy sessions |
| `auth.refresh_dashboard` | Optionally sends `refresh-antigravity` to a local quota dashboard loopback socket |

---

## Development & Verification

```powershell
# TypeScript strict type-checking
npm run typecheck

# TypeScript unit tests (Node 24+ native TS runner)
npm test

# Python helper syntax check & unit tests
python -m py_compile server/pty_login_helper.py
python -m unittest discover -s tests -v

# Hot-reload in Paseo
paseo plugin reload antigravity-mobile-auth
paseo plugin logs antigravity-mobile-auth
```

See also: [Architecture & Design Notes](docs/architecture.md) · [Security Policy](SECURITY.md) · [Contributing Guide](CONTRIBUTING.md).

---

## Project Structure

```text
.
├── index.client.tsx          # Paseo client entry (screen, sidebar item, command center)
├── index.server.ts           # Paseo server entry (RPC handlers & cleanup hook)
├── paseo-plugin.json         # Plugin manifest & Paseo version requirement
├── shared/
│   └── contracts.ts          # Zod schemas and typed RPC definitions
├── client/
│   └── auth-screen.tsx       # React Native UI for mobile & desktop Paseo
├── server/
│   ├── config.ts             # Layered runtime configuration resolver
│   ├── parsers.ts            # Pure email masking, OAuth URL/code & usage parsers
│   ├── auth-flow.ts          # OAuth lifecycle, usage parsing, idle agent reloader
│   └── pty_login_helper.py   # Windows ConPTY wrapper for official agy TUI
├── tests/                    # Node & Python unit test suites
├── docs/
│   └── architecture.md       # State machine, reload invariants & troubleshooting
├── local.config.example.json # Example host override config
├── requirements.txt          # Python dependencies (pywinpty)
└── .github/workflows/ci.yml  # Automated TypeScript & Python CI checks
```

---

## License

Released under the [MIT License](LICENSE).
