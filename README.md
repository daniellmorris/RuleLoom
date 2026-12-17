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
- **SQLite-backed persistence** – orchestrator runner configs live in a Prisma-managed SQLite database so additions through the API survive restarts.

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

## Connect an AI assistant

The RuleLoom MCP plugin connects to the Rust RuleLoom orchestrator. Open
**Runners → Connect an AI assistant** in the Rust editor for prompts that
include your server URL.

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
orchestrator URL and the access token used by **Runners**. The helper verifies
the server and saves the connection privately. Python 3.10 or later is required.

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

## Getting Started

```bash
npm ci
npx prisma migrate deploy --schema prisma/schema.prisma
npm run build --workspace rule-loom-orchestrator-ui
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

## Database & Persistence

- Runner definitions managed through the orchestrator API are stored in SQLite. By default, the database file lives at `.ruleloom/orchestrator.db`; override the location with `RULE_LOOM_DATABASE_URL` (e.g., `RULE_LOOM_DATABASE_URL="file:/var/data/ruleloom.db"`).
- Apply schema changes using Prisma migrations:

```bash
npx prisma migrate deploy --schema prisma/schema.prisma
```

- Local development and tests automatically create the database directory if it does not exist. For production/container environments, ensure the target path is writable so orchestrator state survives restarts.

## Testing

```bash
npm test
npm run test:unit
npm run test:workspaces
npm run test:integration
```

## Docker Compose (orchestrator + UI)

To build and run the orchestrator (serving the production UI and REST API) inside Docker:

```bash
./dev.sh
```

This uses `docker-compose.yml` together with `docker/orchestrator.yaml` (which you can edit to point at your own runner configs). Once started, visit <http://localhost:4100> for the UI and <http://localhost:4100/api/docs> for the API explorer.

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
