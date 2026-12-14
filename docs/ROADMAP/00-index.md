# Roadmap (feature-focused, no dates)

Each item lives in its own file with: Overview, Theory/Intent, Implementation Plan, Code Touchpoints, Acceptance Criteria, and Code Cleanliness notes.

## Current priorities

1. Replace the serialized registry-loading compatibility layer with fully runner-scoped plugin catalogs.
2. Add input-specific simulators and the editor simulator/trace experience.
3. Publish a stable UI plugin authoring API with enable/disable and trust controls.
4. Complete safe/declarative plugins and YAML-defined inputs.
5. Add project revisions to the editor deployment workflow so a managed release can retain the original source files.

## Feature status

- **Implemented:** UI validation highlights, canvas notes, array connector labels, core utility closures, and closure namespacing.
- **Operational foundation:** side-effect-safe simulation, YAML testing, authenticated runner chaining, and multiple input instances.
- **Partial product surface:** the Rust WASM simulator can run safe core/YAML flows and show traces; input-specific simulators, canvas highlighting, browser plugin bundles, and the broader UI plugin system remain.
- **Design stage:** safe plugins and YAML-defined inputs.
- **Architecture decision:** The Rust runner starts a single YAML or a folder project directly. Deployment management is optional. The editor uses the Rust management APIs for runner health and releases.
- **Storage decision:** runner documents use pluggable storage with portable files as the default, memory for ephemeral/browser demos, and optional Prisma/SQLite for database deployments.

## Project workspace and deployments

- **Project** opens a folder, edits its flows, and saves changes to the original files. A local project works without a connected runner.
- **Runners** holds runner health, configuration, job controls, and release history. The editor’s **Deploy** action opens the runner picker and release review. Add project releases once the API can store every source file in a revision.
- **Samples** starts with user-selected, redacted trigger payloads saved as replayable fixtures. Consider an opt-in, bounded capture mode once that replay workflow is useful. Keep capture disabled by default and omit credentials and request metadata that the flow does not need.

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
