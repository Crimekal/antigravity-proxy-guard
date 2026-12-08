---
name: proxy-guard
description: Open and manage the Antigravity Proxy Guard panel, inspect proxy health or Google region eligibility, detect proxy ports, or toggle proxy environment variables with automatic restart.
---

# Proxy Guard Skill

When the user asks to check proxy status, test proxy connectivity or Google region eligibility, open the Proxy Guard panel, detect a local proxy port, or enable/disable Antigravity's proxy environment variables:

1. Call the `open_proxy_guard` tool on the `proxy-guard_monitor` MCP server (pass `{}`).
2. That tool opens the interactive **代理守护** UI in the side pane and returns the current proxy state summary (including the offline local fallback URL `http://127.0.0.1:...`).
3. Keep your reply concise, include the clickable offline local panel URL if helpful (especially when the side pane fails to load), and point out whether Antigravity needs a restart if the user-level `HTTP_PROXY` port differs from the currently active process port.