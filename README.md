# RuleLoom

RuleLoom runs YAML workflows with a Rust engine. Workflows can run on demand,
receive HTTP or MQTT messages, connect to WebSocket services, or run on a
schedule. The React editor includes a browser simulator built from the same
Rust engine.

## Run the example

```sh
docker compose up --build orchestrator
curl -fsS http://127.0.0.1:4100/__ruleloom/health
curl -fsS http://127.0.0.1:4100/echo \
  -H 'Content-Type: application/json' -d '{"message":"hello"}'
```

Open <http://127.0.0.1:4100> for the editor or
<http://127.0.0.1:4100/admin/> for the administration UI. Docker Compose
stores runner configs in a volume. Set `RULE_LOOM_RUNNER_TOKEN` before using
the example runner endpoint outside local development.

## Local development

Run the Rust orchestrator on port 4100:

```sh
cargo run --locked --manifest-path rust-backend/Cargo.toml -- orchestrate docker/orchestrator.yaml
```

Build the frontend so the same server can serve its static assets:

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130 --locked
npm ci
npm run build
npm run check
```

With Google Chrome installed, run `npm run test:gui` to build the app and
run the GUI suite in Chrome. It starts isolated local runners and checks
canvas wiring, object editing, YAML import recovery, GitHub plugin integrity,
and release rollback across restarts. The GitHub checks use a local fixture.

Only development and frontend builds require Node.js. The production image
runs the native Rust binary and contains the built frontend assets. For a
workflow with its own standalone listeners, use
`rule-loom-backend serve path/to/runner.yaml`.

## Repository layout

| Path | Purpose |
| --- | --- |
| [rust-backend](rust-backend/) | Engine, runner, orchestrator, native plugins and browser WASM entry point |
| [plugins](plugins/) | Bundled plugin manifests for the Rust loader and editor |
| [packages/ui-v2](packages/ui-v2/) | Visual YAML editor, plugin catalog and simulator |
| [packages/rule-loom-orchestrator-ui](packages/rule-loom-orchestrator-ui/) | Administration UI |
| [tests/integration/configs](tests/integration/configs/) | YAML workflow and service fixtures |

See [configuration](docs/CONFIGURATION.md), [architecture](docs/ARCHITECTURE.md),
the [orchestrator API](docs/openapi.yaml), and the
[browser simulator](docs/BROWSER_SIMULATOR.md).
