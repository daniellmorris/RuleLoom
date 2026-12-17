---
name: ruleloom-connect
description: Connect Codex or Claude Code to an existing RuleLoom orchestrator, verify its management API and runner list, or troubleshoot URL, token, and TLS errors.
---

# Connect to RuleLoom

If the RuleLoom `connection_status` MCP tool is available, call it first. If the user supplied a RuleLoom URL, compare it with the returned URL, allowing a trailing slash. Reuse the saved connection only if it succeeds and matches the requested server. If the connection is missing, invalid, or points to a different server, follow the setup below before validating or preparing any upload.

1. Use the RuleLoom URL supplied by the user or copied from the editor's **Runners** guide. If there is no supplied URL or working saved connection, ask for the orchestrator URL reachable from the assistant's environment. Loopback addresses such as `http://127.0.0.1:4100` only work when the assistant and orchestrator share the same machine.
2. Resolve `scripts/connection.py` relative to this skill. Run its `check` command first to reuse an existing connection. If setup is needed, give the user the actual command with its absolute path, for example `python3 "/path/to/ruleloom-connect/scripts/connection.py" configure`. The user enters the URL and the same server access token they use for the **Runners** screen in their own terminal. The token prompt is hidden. Keep the token out of chat, command arguments, and repository files. An unauthenticated loopback development instance can leave the prompt blank.
3. After setup, run `check` in the assistant's environment. It verifies the server identity through `/api/meta` and reads `/api/runners`. Report the verified connection and runner names. Setup and verification make no runner changes.

The helper requires Python 3.10 or later. It saves the connection under `~/.config/ruleloom/connection.json` or `$XDG_CONFIG_HOME/ruleloom/connection.json`, with owner-only permissions. Codex and Claude Code share this file. The installed plugin starts its MCP server automatically.

For a 401, rerun `configure` with the current orchestrator token. It is the value configured as `auth.token` by the server administrator. For a certificate error, use a trusted HTTPS certificate or run `configure --ca-file /absolute/path/to/trusted-ca.pem`. For a timeout, verify the URL and network access from the assistant's machine. Configure validates the connection before replacing a previously saved connection.

## Validate before uploading

When helping with a runner YAML upload or deployment, use `validate_runner_yaml` on the complete YAML intended for that action. Proceed to the review flow only when the tool returns `valid: true`. If it returns `valid: false` or the tool call fails, stop before upload and explain what needs to be fixed. If you edit the YAML after a successful check, validate the updated version. An assembled multi-file project needs to be validated as the final YAML document.

The plugin exposes verification and validation. Apply uploads and deployments in RuleLoom's review flow.
