# Security Policy

## Security Model

`antigravity-mobile-auth` is designed around a strict **zero credential tampering** model:

- It **never** reads, copies, caches, exports, or modifies OS keyring credentials (such as Windows Credential Manager entries), OAuth refresh/access tokens, or IDE `state.vscdb` files.
- It delegates all authentication operations exclusively to the official Antigravity CLI (`agy`) running in Remote SSH mode (`SSH_CONNECTION=paseo`).
- Extracted authorization links are validated to match `https://accounts.google.com/o/oauth2/...`.
- Email addresses are masked (`abcd***ef@domain.com`) before being returned over RPC or surfaced in UI error strings.

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.1.x` | Yes |

## Reporting a Vulnerability

If you discover a security vulnerability, credential exposure risk, or command injection vector:

1. **Do not** open a public GitHub issue with sensitive details or exploit payloads.
2. Report it privately using GitHub Security Advisories (`Security` tab -> `Report a vulnerability` on this repository).
3. Include a minimal reproduction, affected versions (Paseo, `agy`, OS), and impact assessment.

We aim to acknowledge reports within 72 hours and publish a fix promptly once verified.
