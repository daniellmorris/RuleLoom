# RuleLoom Monorepo

RuleLoom is a configuration-first execution platform for composing rules, closures, and service flows in TypeScript and YAML. This monorepo contains the core engine, reusable closure library, and tooling that turns YAML configs into running HTTP services or orchestrated multi-flow applications.

## Highlights

- **Closure-driven rules engine** – `rule-loom-engine` executes named closures in sequence, supports branch inference, condition chaining, and inline flow invocations.
- **Config-first authoring** – write YAML to define inputs, flows, inline steps, and `$call` expressions without touching TypeScript.
- **Core closure library** – `rule-loom-core` ships practical building blocks (`core.assign`, `core.respond`, `core.for-each`, comparisons, includes, length, …).
- **CLI runner + orchestrator** – run a single configuration via `ruleloom-runner`, or mount multiple configs behind one Express server with `ruleloom-orchestrator`.
- **Inline lambdas and closure references** – nest step arrays directly in parameters and call closures inline with `$call`.
- **Scheduled flows** – run jobs on cron/intervals using Bree-backed scheduler.
- **OpenAPI orchestrator API** – create/destroy runners, inspect routes, and view scheduler state via REST.
- **Pluggable runner storage** – use portable workspace files by default, ephemeral memory for demos/tests, or optional Prisma-backed SQLite persistence.
- **In-browser safe simulation** – `ui-v2` can boot the real engine and core closures in a WebContainer, seed JSON state, and display recorder traces without a backend.

## Repository Layout

| Package | Description |
| --- | --- |
| [`rule-loom-lib`](packages/rule-loom-lib/README.md) | Shared utilities (loggers, future helpers) consumed by other packages. |
| [`rule-loom-engine`](packages/rule-loom-engine/README.md) | Core execution engine that processes flows, closures, branching, and `$call` directives. |
| [`rule-loom-core`](plugins/rule-loom-core/README.md) | Reusable namespaced closures for state, response, branching, collections, dates, strings, math, and runner chaining. |
| [`plugins`](plugins/) | Input and closure plugins for HTTP, scheduler, WebSocket, MQTT, AI, data stores, and external services. |
| [`rule-loom-runner`](packages/rule-loom-runner/README.md) | CLI + library for serving a single YAML config over HTTP. |
| [`rule-loom-orchestrator`](packages/rule-loom-orchestrator/README.md) | Aggregates multiple runner configs behind one Express app. |
| [`rule-loom-testing`](packages/rule-loom-testing/README.md) | YAML test runner with mocks, expectations, traces, and CI-friendly reporters. |
| [`ui-v2`](packages/ui-v2/README.md) | Visual YAML editor with validation, notes, dynamic connectors, dashboards, and trusted UI plugins. |

## Documentation

- [Architecture Guide](docs/ARCHITECTURE.md) – high-level overview, data flow, and package interactions.
- [Configuration How-To](docs/CONFIGURATION.md) – detailed YAML schema, closure types, branching rules, `$call`, and inline lambdas.

## Getting Started

```bash
npm ci
npm run build
```

Run the sample HTTP runner:

```bash
npm run dev              # ts-node entry for rule-loom-runner
# in another terminal
curl -X POST http://localhost:3000/echo -d '{"userId":"abc","items":["A","B"]}' -H 'Content-Type: application/json'
```

Run the orchestrator with the bundled example:

```bash
npx ruleloom-orchestrator --config packages/rule-loom-orchestrator/config/example.orchestrator.yaml --port 4100
```

## Runner Storage

- The orchestrator defaults to a file workspace beside its configuration. `workspace.yaml` stores runner metadata and managed runner documents live under `runners/`.
- Set `storage.driver: memory` for ephemeral tests or WebContainer-style demos.
- Set `storage.driver: prisma` to use the existing Prisma/SQLite adapter. Configure `RULE_LOOM_DATABASE_URL` and apply migrations before starting it:

```bash
npx prisma migrate deploy --schema prisma/schema.prisma
```

- File storage uses atomic replacement and content revisions to prevent stale editor sessions from silently overwriting newer changes. Persist the workspace directory in production.

## Testing

```bash
npm test
npm run test:unit
npm run test:workspaces
npm run test:integration
```

The [in-browser simulator guide](docs/BROWSER_SIMULATOR.md) describes the WebContainer demo, supported closure/plugin boundary, and required deployment headers.

## Docker Compose (orchestrator + UI)

To build and run the orchestrator (serving the production UI and REST API) inside Docker:

```bash
./dev.sh
```

This uses `docker-compose.yml`, `docker/orchestrator.yaml`, and `docker/runner.yaml`. The default container persists a file workspace in the `ruleloom-workspace` volume; Prisma migrations run only when `RULE_LOOM_STORAGE_DRIVER=prisma`. The canonical `ui-v2` editor is at <http://localhost:4100>, the temporary legacy administration UI is at <http://localhost:4100/admin/>, and the API explorer is at <http://localhost:4100/api/docs>.

The compose stack binds to localhost by default and supplies `local-development-token` for the sample dashboard flow endpoint. Set `RULE_LOOM_RUNNER_TOKEN` in a local `.env` to replace it; production deployments must use secret management and a random token. The sample exposes only the read-only `dashboard-data` flow through `allowedFlows`.

## Examples

- JavaScript plugin: `examples/plugins/example-plugin` with `examples/plugin-runner.yml`.
- TypeScript plugin: `examples/plugins/example-plugin-ts` (build then run with `examples/plugin-runner-ts.yml`).

## Development Notes

- TypeScript project references (see `tsconfig.base.json`) ensure packages build in dependency order (`lib` → `engine` → `core` → `runner` → `orchestrator`).
- Build outputs live under each package’s `dist/` directory.
- `package-lock.json` is committed; use `npm ci` in CI and clean environments.
- Never commit `.env` files. Copy `.env.example` locally and provide production values through secret management.
- When adding new closure metadata (e.g., functional parameters), update `rule-loom-engine`’s `ClosureDefinition` and the runner schema to keep YAML parsing aligned.

Happy harvesting! 🚜
