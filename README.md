# AIRC — AI & IDE Remote Control

Minimal, zero-dependency remote control web app for **Claude Code**, **Claude in Cursor**, **Cursor IDE**, and **Antigravity IDE**.

## Simple 2-Step Setup (Windows + GitHub Pages + Tailscale)

1. **Install the Windows Bridge app**:
   ```bash
   npm run install:win
   ```
   This installs **AIRC Bridge** in your Start Menu and Desktop. Open it, enter your **Google Email** (same account as Antigravity) and **Google OAuth Client ID** (Authorized JS Origin: `https://zishaan1911.github.io`), then click **Save & Start Bridge** (starts the local server + `tailscale funnel --bg 4173`).
2. **Open the Web App**:
   Click **Open Web App** (or **Copy Phone Link**) in AIRC Bridge to open `https://zishaan1911.github.io/AIRC/` pre-linked to your Tailscale Serve URL, then click **Sign in with Google**.

## Manual / CLI Mode

```bash
npm start
```

Configuration can live in `.airc-config.json` (gitignored) or environment variables:
- `AIRC_ALLOWED_EMAIL`, `AIRC_GOOGLE_CLIENT_ID`: Google Sign-In allowlist
- `AIRC_ALLOWED_ORIGINS`: Comma-separated CORS origins (defaults to `https://zishaan1911.github.io` + localhost)
- `AIRC_PORT` (default `4173`), `AIRC_HOST` (default `127.0.0.1`), `AIRC_TOKEN`, `AIRC_ROOTS`
- `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN`: Antigravity `ConversationService` connection

## Known Shortcuts

- **Claude tool approvals**: Uses `permission_denials` + `--resume --allowedTools` after a turn rather than a mid-turn MCP permission server.
- **Cursor**: Uses `cursor-agent` if installed on `PATH`; otherwise opens Cursor's Agent Window (`--glass`). Use **Claude in Cursor** for full headless streaming in the same workspace.
- **Antigravity**: Polls `GetConversation` and stops polling on **Stop** because `ConversationService` does not expose a cancel RPC.
- **Sessions**: Auth sessions are stored in-memory (restarting AIRC requires signing in again).

## Tests

```bash
npm test
```
