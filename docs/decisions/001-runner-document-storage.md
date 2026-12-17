# Decision: File-first runner document storage

## Status

Accepted.

## Context

`rule-loom-editor` edits one runner configuration document at a time, while the orchestrator provides the multi-runner management boundary. Requiring a database for this workflow makes local use, Docker deployment, Git-based workflows, and browser-hosted demonstrations more complicated than the underlying problem requires.

The management API still needs a consistent persistence contract, safe concurrent updates, and a path to database-backed deployments.

## Decision

The orchestrator owns a `RunnerStore` contract and selects an adapter from its configuration:

- `file` is the default persistent adapter.
- `memory` is ephemeral and intended for tests, examples, and browser/WebContainer demonstrations.
- `prisma` preserves the database-backed option, currently using SQLite.

The console talks only to the orchestrator API and never depends directly on a storage adapter.

## File workspace

A file store directory has this shape:

```text
workspace/
├── workspace.yaml
└── runners/
    └── <runner-id>-<hash>.yaml
```

`workspace.yaml` contains runner identity, base path, source location, and timestamps. Managed configuration documents remain ordinary RuleLoom YAML files. Writes use temporary files and atomic rename. Managed paths are constrained to the `runners/` directory and symlink targets are rejected.

Configurations initially loaded from an explicit external path remain references. Saving inline content through the management API adopts that configuration into the managed workspace.

## Revisions and live replacement

Each stored runner has a revision derived from its base path and configuration content. `GET /api/runners/{id}/config` returns that revision. Clients send it with `PUT /api/runners/{id}`; stale revisions return HTTP 409.

Configuration validation and replacement remain transactional: invalid replacements do not stop the current runner, and persistence conflicts restore the previous live instance.

## Browser demonstrations

The memory adapter supports an ephemeral orchestrator. A fuller browser demo can boot the Node orchestrator inside a WebContainer and use the same file adapter against its virtual in-memory filesystem. WebContainers expose standard read/write filesystem operations, so this does not require a separate persistence model: <https://webcontainers.io/guides/working-with-the-file-system.html>.

Persistent browser-only drafts may later use IndexedDB, but that adapter is not required for the orchestrator boundary.

## Prisma providers

Prisma remains useful for database-backed deployments, but a single generated client does not dynamically support every database provider. Prisma schemas have one datasource, and database driver adapters are provider-specific. Additional PostgreSQL or MySQL support should therefore ship as provider-specific generated clients and migrations behind the same `RunnerStore` contract:

- <https://www.prisma.io/docs/orm/prisma-schema/overview/data-sources>
- <https://www.prisma.io/docs/orm/core-concepts/supported-databases/database-drivers>

SQLite remains the only Prisma adapter implemented until another provider has a concrete deployment requirement.

## Consequences

- A local or Docker deployment no longer requires a database or migrations.
- Runner files can be inspected, backed up, and versioned with ordinary tooling.
- Tests can use memory without filesystem or database setup.
- Database persistence remains available without leaking Prisma into the console API.
- Multi-process file writers are not supported; deployments requiring that concurrency should use a database adapter.
