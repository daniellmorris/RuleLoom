---
name: ruleloom-connect
description: Connect Codex or Claude Code to an existing RuleLoom orchestrator, verify its management API and runner list, or troubleshoot URL, sign-in, and TLS errors.
---

# Connect to RuleLoom

If the RuleLoom `connection_status` MCP tool is available, call it first. If the user supplied a RuleLoom URL, compare it with the returned URL, allowing a trailing slash. Reuse the saved connection only if it succeeds and matches the requested server. If the connection is missing, invalid, or points to a different server, follow the setup below before validating or preparing any upload.

1. Use the RuleLoom URL supplied by the user or copied from the editor's **Runners** guide. If there is no supplied URL or working saved connection, ask for the orchestrator URL reachable from the assistant's environment. Loopback addresses such as `http://127.0.0.1:4100` only work when the assistant and orchestrator share the same machine.
2. Resolve `scripts/connection.py` relative to this skill. If MCP is unavailable, use the helper's `check` command to inspect the saved connection. When setup is needed, show the user the executable command with its actual absolute path, for example `python3 "/path/to/ruleloom-connect/scripts/connection.py" configure`, and end the turn so they can run it in their own terminal. Only the user runs `configure`. They enter the same admin username and password they use in the editor, with the password hidden. Never ask for either credential in chat. Local servers without admin login can connect without credentials.
3. After setup, run `check` in the assistant's environment. It verifies the server identity through `/api/meta` and reads `/api/runners`. Report the verified connection and runner names. Setup and verification make no runner changes.

The helper requires Python 3.10 or later. It saves the connection under `~/.config/ruleloom/connection.json` or `$XDG_CONFIG_HOME/ruleloom/connection.json`, with owner-only permissions. Codex and Claude Code share this file. The installed plugin starts its MCP server automatically.

The helper saves the expiring session, never the admin password. If the session expires or the saved connection uses the retired token flow, ask the user to run `configure` again. For a certificate error, use a trusted HTTPS certificate or run `configure --ca-file /absolute/path/to/trusted-ca.pem`. For a Cloudflare Access redirect, ask the user to install `cloudflared` and run the setup command with `configure --cloudflare-access`. They complete Cloudflare sign-in in their browser, then enter the RuleLoom credentials in the terminal. If either session expires, run the same command again. For a timeout, check that the assistant can reach the server. Configure verifies the connection before replacing the saved session.

## Validate before uploading

When helping with a runner YAML upload or deployment, use `validate_runner_yaml` on the complete YAML intended for that action. Proceed to the review flow only when the tool returns `valid: true`. If it returns `valid: false` or the tool call fails, stop before upload and explain what needs to be fixed. If you edit the YAML after a successful check, validate the updated version. An assembled multi-file project needs to be validated as the final YAML document.

The plugin exposes verification and validation. Apply uploads and deployments in RuleLoom's review flow.
