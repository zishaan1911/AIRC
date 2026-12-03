# AIRC — AI & IDE Remote Control

Minimal, zero-dependency remote control web app for **Claude Code**, **Claude in Cursor**, **Cursor IDE**, and **Antigravity IDE**.

## Quickstart

```bash
npm start
```

On startup, AIRC binds to `127.0.0.1:4173` and prints your access token (saved to `.airc-token` with `0600` permissions if `AIRC_TOKEN` is not set).

### Environment Variables

- `AIRC_PORT`: HTTP port (default `4173`)
- `AIRC_HOST`: Bind address (default `127.0.0.1`)
- `AIRC_TOKEN`: Static access token (overrides `.airc-token`)
- `AIRC_ROOTS`: Allowed workspace roots separated by `;` on Windows or `:` on Unix (default: current directory)
- `AIRC_SECURE_COOKIE=1`: Force `Secure` attribute on session cookies
- `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN`: Antigravity `ConversationService` connection (can also be entered in the UI)
- `AIRC_CLAUDE_BIN`, `AIRC_CURSOR_EXE`, `AIRC_CURSOR_CLI`, `AIRC_CURSOR_AGENT_BIN`, `ANTIGRAVITY_CLI`: Optional binary overrides

## Internet Access

Keep AIRC bound to `127.0.0.1` and expose it over HTTPS:

- **Tailscale Serve** (private tailnet HTTPS):
  ```bash
  tailscale serve 4173
  ```
- **Cloudflare Tunnel**:
  ```bash
  cloudflared tunnel --url http://127.0.0.1:4173
  ```

## Known Shortcuts

- **Claude tool approvals**: Uses `permission_denials` + `--resume --allowedTools` after a turn rather than a mid-turn MCP permission server.
- **Cursor**: Uses `cursor-agent` if installed on `PATH`; otherwise opens Cursor's Agent Window (`--glass`) for the workspace. Use **Claude in Cursor** for full headless streaming in the same workspace.
- **Antigravity**: Polls `GetConversation` and stops polling on **Stop** because `ConversationService` does not expose a cancel RPC.
- **Sessions**: Auth sessions are stored in-memory (restarting AIRC requires signing in again).

## Tests

```bash
npm test
```
