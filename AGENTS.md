# Repository Guidelines

## Project Structure & Modules
- The Rust backend, native plugins, and browser WASM library live under `rust-backend/`. Plugin manifests and YAML plugin documentation live under `plugins/`.
- The React editor and administration UI are npm workspaces under `packages/`. Build artifacts go to their respective `dist/` directories.
- Backend integration tests and reference expectations live under `rust-backend/tests/`. Shared YAML fixtures and frontend integration tests live under `tests/integration/`.
- Shared docs live under `docs/`.

## Build, Test, and Run
- `npm ci` installs frontend and test dependencies.
- `npm run build` builds both frontend packages and the editor's WASM module. Build TypeScript through the workspace scripts so generated files stay outside `src/`.
- `npm run check` builds the frontend, runs both test suites, and checks the diff for whitespace issues.
- `npm run test:backend` runs the native integration tests. See [backend coverage](docs/RUST_BACKEND_PARITY.md) for opt-in services.
- `npm run dev` starts the Rust orchestrator on the sample config. `./dev.sh` starts the Dockerized stack.

## Coding Style & Naming
- TypeScript, ES modules, `strict` mode enforced via `tsconfig.base.json`; keep outputs typed.
- Prefer 2-space indentation, single quotes, and explicit return types for exported functions.
- Export small utilities from package `src/` index files; keep cross-package imports using workspace path aliases defined in `tsconfig.base.json`.
- Keep closures, flows, and schema types documented inline when adding metadata or new parameters.

## Testing Guidelines
- Use Cargo integration tests for backend changes and Vitest `*.spec.ts` or `*.spec.tsx` files for frontend changes.
- Favor Vitest for new suites; mock external services and cover happy + error branches for closures and orchestrator routes.
- Integration tests should spin minimal configs and assert HTTP behavior; keep shared YAML fixtures under `tests/integration/configs/`.
- Aim to cover new public APIs and any change in flow parsing/validation logic.

## Commit & Pull Requests
- Use concise, imperative commit subjects (e.g., “Add closures tab”, “Fix Slack plugin auth”) and keep body wrapped at ~72 chars when needed.
- For PRs: include a short summary, linked issue/ticket, testing notes (`npm run test`, `npm run test:integration`), and screenshots for UI changes (`rule-loom-orchestrator-ui` / `ui-v2`).
- Highlight schema or migration changes and any new environment variables (e.g., `RULE_LOOM_DATABASE_URL`) in the description.

## Security & Configuration Tips
- Do not commit secrets; prefer environment variables and `.env` files excluded from VCS.
- When adding new plugins or inputs, validate untrusted payloads at the boundary and keep defaults non-destructive (read-only where possible).
- Ensure SQLite schema changes are idempotent for Docker and CI environments; document required ports or external services in the PR.
