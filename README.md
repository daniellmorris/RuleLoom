# RuleLoom

RuleLoom runs YAML workflows with a Rust engine. Workflows can run on demand,
receive HTTP or MQTT messages, connect to WebSocket services, or run on a
schedule. The React editor includes a browser simulator built from the same
Rust engine.

[Try the browser demo](https://daniellmorris.com/ruleloom/demo/) or see the [documentation index](docs/index.md) for guides and reference material.

## Run the example

```sh
docker compose up --build orchestrator
curl -fsS http://127.0.0.1:4100/__ruleloom/health
curl -fsS http://127.0.0.1:4100/echo \
  -H 'Content-Type: application/json' -d '{"message":"hello"}'
```

Open <http://127.0.0.1:4100> for RuleLoom Editor. Use **Runners** to check
health and manage releases. The legacy `/admin/` link opens **Runners**. Docker Compose
stores runner configs in a volume. Set `RULE_LOOM_RUNNER_TOKEN` before using
the example runner endpoint outside local development.

### Deploy from the editor

1. Open **Runners** to add a runner, check health, and inspect routes and
   scheduled jobs. A runner can use editor YAML or a server-side config path.
2. Edit the flow in **Editor** and click **Deploy**. Choose a runner if you have several.
   Review the YAML changes and any resolved GitHub commits before applying.
3. Use **Release history** on the runner to preview a rollback and restore
   a prior revision.

The editor prompts for [admin sign-in](docs/CONFIGURATION.md#admin-sign-in) when enabled.

For a standalone installation, use `rule-loom-backend serve runner.yaml`
to start the runner’s own inputs. It does not require the management UI.

## Connect an AI assistant

Open **Runners → Connect an AI assistant** for the setup guide. The plugin
marketplace is hosted in the RuleLoom GitHub repository. The clients fetch
the plugin automatically.

**Codex**

```sh
codex plugin marketplace add daniellmorris/RuleLoom --sparse .agents/plugins
codex plugin add ruleloom@ruleloom-plugins
```

**Claude Code**

```sh
claude plugin marketplace add daniellmorris/RuleLoom
claude plugin install ruleloom@ruleloom-plugins
```

Start a new session and ask Codex to use **$ruleloom-connect**, or run
`/ruleloom:ruleloom-connect` in Claude Code. The skill shows the command for
the installed connection helper. Run it in your terminal and enter the
orchestrator URL and your RuleLoom admin username and password. The helper
verifies the server and saves only the expiring session privately. Python 3.10 or later is required.

Ask the assistant to **validate runner YAML** before uploading it. Fix reported
issues and validate again before proceeding.

### Test the plugin before publishing

Use your checkout path in place of `/path/to/RuleLoom` and an isolated client
configuration when checking an unpublished build.

1. Run `claude plugin validate /path/to/RuleLoom` and
   `claude plugin validate /path/to/RuleLoom/.agents/plugins/ruleloom`.
2. Add the checkout as a local marketplace with
   `codex plugin marketplace add /path/to/RuleLoom` and
   `claude plugin marketplace add /path/to/RuleLoom`. Install the plugin from
   that marketplace with the client install commands above.
3. In a fresh session, verify the installed setup skill and the
   `connection_status` and `validate_runner_yaml` tools. Use a test
   orchestrator to check missing credentials, a valid connection, and both
   valid and invalid YAML before publishing the marketplace update.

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
| [packages/rule-loom-editor](packages/rule-loom-editor/) | Visual YAML editor, simulator, runner targets, and deployments |
| [tests/integration/configs](tests/integration/configs/) | YAML workflow and service fixtures |

See [configuration](docs/CONFIGURATION.md), [architecture](docs/ARCHITECTURE.md),
the [orchestrator API](docs/openapi.yaml), and the
[browser simulator](docs/BROWSER_SIMULATOR.md).
