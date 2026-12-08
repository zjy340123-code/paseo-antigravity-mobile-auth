# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-08

### Added
- Initial public release of `antigravity-mobile-auth` for Paseo (`>= 0.17.6`).
- Official Remote SSH Google OAuth login & interactive `/logout` flow via Windows ConPTY (`server/pty_login_helper.py`).
- Automatic and manual safe reloading of `idle` / `error` Antigravity agent sessions via Paseo's native `agent.reload()` API, strictly skipping running/busy agents.
- Live quota summary parsing supporting both `agy usage --json` (`1.5.22+`) and fallback `agy -p /usage`.
- Layered runtime configuration resolver (`server/config.ts`) supporting environment variables, gitignored `local.config.json`, and automatic `PATH` detection with zero hardcoded host paths.
- Optional integration with local multi-account quota snapshots and loopback dashboard refresh.
- Bilingual documentation (`README.md` and `README.zh-CN.md`), MIT license, and GitHub Actions CI (`typecheck` + Python syntax check).
