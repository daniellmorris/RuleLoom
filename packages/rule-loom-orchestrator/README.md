# rule-loom-orchestrator

`rule-loom-orchestrator` composes multiple RuleLoom Runner configurations behind a single Express server. Each runner is mounted under a base path, shares logging, exposes a health endpoint, and can be managed dynamically via an OpenAPI-first API.

## Features

- Load multiple static runner configs via YAML.
- Dynamic runner management API (`/api`) for create/list/delete operations.
- Health probe at `/__ruleloom/health` plus per-runner health endpoints.
- Scheduler awareness (surface configured jobs and last run state).
- File-first runner persistence, plus memory and optional Prisma/SQLite adapters.
- Content revisions that reject stale editor saves.
- Transactional runner replacement: invalid replacements leave the existing runner active.
- Optional Bearer authentication for API and metrics endpoints.

## CLI Usage

```bash
npx ruleloom-orchestrator --config orchestrator.yaml --port 4100
```

Options:

- `--config, -c` – path to the orchestrator YAML (defaults to `orchestrator.yaml`).
- `--port, -p` – port to listen on (defaults to `$PORT` env var or `8080`).

## Storage

File storage is the default. It creates a portable workspace containing `workspace.yaml` and managed runner YAML documents under `runners/`:

```yaml
storage:
  driver: file
  directory: ./ruleloom-workspace
```

Use `memory` for ephemeral tests/demos, or opt into the Prisma/SQLite adapter:

```yaml
storage:
  driver: prisma
```

Set `RULE_LOOM_DATABASE_URL` and apply schema changes before starting Prisma storage:

```bash
npx prisma migrate deploy --schema prisma/schema.prisma
```

Environment variables `RULE_LOOM_STORAGE_DRIVER` and `RULE_LOOM_STORAGE_DIR` can override deployment storage without rewriting the orchestrator YAML. The management API returns a SHA-256 revision with runner documents; send it with updates to detect concurrent edits.

## Configuration Structure

```yaml
version: 1
storage:
  driver: file
  directory: ./ruleloom-workspace
auth:
  token: "${ORCHESTRATOR_TOKEN}" # resolve before deployment; omit only on trusted networks
  protectMetrics: true
runners:
  - name: echo
    config: ../rule-loom-runner/config/example.http.yaml
    basePath: /echo
```

Each entry is loaded with `rule-loom-runner`, and the Express app is mounted at `basePath` (default `/`). `rule-loom-orchestrator` also registers a health probe at `/__ruleloom/health`.

## Management API

An OpenAPI 3.0 spec is served at `/api/docs` (Swagger UI). Core endpoints include:

- `GET /api/runners` – list current runner instances.
- `GET /api/health`, `GET /api/meta` – service health and build metadata.
- `POST /api/runners` – create a runner from a YAML config path (optionally specify `id`/`basePath`).
- `GET /api/runners/{id}` – inspect routes, scheduler jobs, and metadata.
- `GET /api/runners/{id}/config` – load YAML plus its current revision.
- `PUT /api/runners/{id}` – validate, replace, and persist YAML; include `revision` to reject stale saves.
- `DELETE /api/runners/{id}` – stop and remove a runner.
- `GET /api/runners/{id}/routes`, `/jobs`, `/health` – inspect configuration and runtime state.

When `auth.token` is set, send `Authorization: Bearer <token>` to `/api` and, by default, `/metrics`. Without a token the API is unauthenticated and should only be exposed on a trusted network.

## Web UI

When the UI packages are built, the orchestrator serves the canonical `ui-v2` editor at `/` and the temporary legacy runner-administration UI at `/admin`. The legacy surface remains until its runner CRUD, health, route/job inspection, configuration, and visualization features are ported to `ui-v2`. Static UI routing intentionally does not use a catch-all, so runner-owned GET routes continue to reach the dispatcher.

## Programmatic Usage

```ts
import { createOrchestrator } from 'rule-loom-orchestrator';

const { app, registry, listen, close } = await createOrchestrator('orchestrator.yaml');
await listen(4100);
console.log(registry.list().map((runner) => runner.id));
// ... later
await close();
```

## Development

- Depends on `rule-loom-runner` and `rule-loom-lib`; ensure both are built first (handled by workspace references).
- Build with `npm run build --workspace rule-loom-orchestrator`.
- Sample configuration lives at `config/example.orchestrator.yaml`.
- Run `npx prisma migrate dev --schema prisma/schema.prisma` only when changing the optional Prisma storage schema.
