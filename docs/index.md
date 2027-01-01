# RuleLoom

RuleLoom runs YAML workflows with a Rust engine. Trigger workflows on a schedule,
from HTTP or MQTT messages, through an outbound WebSocket connection, or on
demand. Use the visual editor to build flows and run them against mock input in
the browser.

- [Try the browser demo](https://daniellmorris.com/ruleloom/demo/) to edit and run sample workflows.
- [Run your first workflow](quickstart.md) with Docker Compose and an HTTP request.
- [Simulate a flow](BROWSER_SIMULATOR.md) with the browser-based Rust engine.
- [Connect Codex or Claude Code](assistant.md) to validate runner YAML.
- [Deploy and roll back a runner](deployment.md) from the editor.
- [Look up runner configuration](CONFIGURATION.md) for inputs, closures, and plugins.
- [Integrate with the orchestrator](api.md) using its HTTP API.
