## Summary

<!-- Briefly describe what this PR changes and why. -->

## Verification Checklist

- [ ] `npm run typecheck` passes with 0 errors
- [ ] `npm test` passes
- [ ] `python -m unittest discover -s tests` passes
- [ ] No hardcoded local machine paths or `local.config.json` committed
- [ ] Preserves zero-credential-tampering boundary (no OS keyring / token file access)
- [ ] Email outputs remain masked
