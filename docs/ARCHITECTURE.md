# RuleLoom architecture

The Rust engine evaluates YAML flows, resolves templates and inline closure
calls, and records execution traces. The standalone runner attaches configured
input listeners. The orchestrator mounts runners under HTTP paths, starts
their background inputs, exposes management endpoints, and persists runner
documents and revisions.

```mermaid
flowchart LR
  Inputs["HTTP, scheduler, MQTT, WebSocket"] --> Runner["Rust runner"]
  Runner --> Engine["Rust flow engine"]
  Engine --> Plugins["Native plugins and YAML closures"]
  API["Rust orchestrator API"] --> Runner
  API --> Storage["File workspace, SQLite, or memory"]
  App["React editor"] --> API
  App --> Wasm["Rust engine in a browser WASM worker"]
```

The native process loads plugin manifests from local directories or cached
GitHub archives. Declarative plugins define inline YAML closures. A plugin
that needs native code must be registered in the host binary. See
[configuration](CONFIGURATION.md) for plugin sources and integrity checks.

## Editor and simulator

The editor stores a YAML document model, builds the canvas from its flows,
and uses plugin manifests to display parameters and connectors. The
orchestrator serves the editor and administration UI as static assets. YAML
and mock input used in browser simulation go to the WASM worker. Production
runner execution uses the orchestrator API. See [browser simulator](BROWSER_SIMULATOR.md).

## Storage

File storage uses a workspace directory and content revisions. SQLite
initializes its own schema. Use memory storage for disposable instances.
