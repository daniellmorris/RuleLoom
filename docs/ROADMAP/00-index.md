# Roadmap (feature-focused, no dates)

Each item lives in its own file with: Overview, Theory/Intent, Implementation Plan, Code Touchpoints, Acceptance Criteria, and Code Cleanliness notes.

## Current priorities

1. Replace the serialized registry-loading compatibility layer with fully runner-scoped plugin catalogs.
2. Add input-specific simulators and the editor simulator/trace experience.
3. Publish a stable UI plugin authoring API with enable/disable and trust controls.
4. Complete safe/declarative plugins and YAML-defined inputs.
5. Port the remaining runner-administration views into `ui-v2`, then retire the legacy `rule-loom-orchestrator-ui` package.

## Feature status

- **Implemented:** UI validation highlights, canvas notes, array connector labels, core utility closures, and closure namespacing.
- **Operational foundation:** side-effect-safe simulation, YAML testing, authenticated runner chaining, and multiple input instances.
- **Partial product surface:** the WebContainer simulator can run safe core/YAML flows and show traces; input-specific simulators, canvas highlighting, browser plugin bundles, and the broader UI plugin system remain.
- **Design stage:** safe plugins and YAML-defined inputs.
- **Architecture decision:** `ui-v2` is the canonical editor and `rule-loom-orchestrator` is the canonical backend. The empty `orchestrator-v2` specification/package is retired. The legacy orchestrator UI remains temporarily available only to preserve administration features during migration.
- **Storage decision:** runner documents use pluggable storage with portable files as the default, memory for ephemeral/browser demos, and optional Prisma/SQLite for database deployments.

- 01-simulator.md
- 02-ui-validation-highlights.md
- 03-ui-notes.md
- 04-array-connector-labels.md
- 05-safe-plugins.md
- 06-yaml-defined-inputs.md
- 07-yaml-testing-framework.md
- 08-runner-chaining.md
- 09-codebase-review.md
- 10-multiple-input-instances.md
- 11-core-closures.md
- 12-namespacing.md
- 13-ui-plugin-system.md
