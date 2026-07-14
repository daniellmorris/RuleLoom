# rule-loom-orchestrator-ui (legacy administration surface)

Legacy React/Vite management UI served under `/admin` by `rule-loom-orchestrator`. It lists and inspects runner instances through `/api` and provides the original flow visualizer/builder.

```bash
npm run dev --workspace rule-loom-orchestrator-ui
npm run build --workspace rule-loom-orchestrator-ui
```

`packages/ui-v2` is the canonical editor and default UI. Keep this package focused on runner administration until runner CRUD, health, routes, jobs, configuration editing, and visualization have moved to `ui-v2`; do not remove it before that feature-parity gate.
