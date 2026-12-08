# Antigravity 切号助手

A Paseo plugin that assists mobile and desktop users with switching Antigravity accounts via the official Remote SSH OAuth flow and viewing account quotas from the local AI quota snapshot.

It invokes the official `agy` binary under `SSH_CONNECTION` mode to sign out via interactive `/logout`, print the Google OAuth URL, accept the returned authorization code, and display masked account statuses and quota reset times. After switching accounts while Paseo is configured to use SSH mode, it automatically reloads idle Antigravity sessions via Paseo's native `agent.reload()` API so existing idle conversations pick up the new account quota without restarting Paseo; users can also trigger an idle-session reload manually from the plugin screen. It never reads, copies, caches, or modifies OS keyring credentials, OAuth tokens, or `state.vscdb`.

Requires Windows with the Antigravity CLI (`agy`) and Paseo `>=0.17.6`.
