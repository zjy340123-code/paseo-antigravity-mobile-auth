# Contributing

Contributions, bug reports, and improvements for newer Paseo or Antigravity CLI (`agy`) versions are welcome.

## Guidelines

1. **Zero Credential Tampering**: Never introduce code that reads, copies, or modifies OS keyring credentials, OAuth tokens, or `state.vscdb`.
2. **No Hardcoded Machine Paths**: Keep all host-specific paths configurable via `server/config.ts` (environment variables or `local.config.json`). Never commit `local.config.json`.
3. **Privacy**: Always mask email addresses before returning them over RPC or logging errors.
4. **React Native Compatibility**: Keep `client/auth-screen.tsx` compatible with Paseo's mobile and desktop React Native UI components (`@getpaseo/plugin/client/ui`).

## Local Verification

Before opening a pull request, run:

```powershell
npm run typecheck
npm test
python -m py_compile server/pty_login_helper.py
python -m unittest discover -s tests -v
```

If testing with a local Paseo instance:

```powershell
paseo plugin reload antigravity-mobile-auth
paseo plugin logs antigravity-mobile-auth
```
