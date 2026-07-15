# In-browser simulator demo

`ui-v2` includes an opt-in simulator that boots a bundled RuleLoom runtime inside a WebContainer. The configuration and seeded state stay in the browser tab; the demo does not require an orchestrator, database, or local Node.js process after the page is loaded.

## Run locally

```bash
npm install
npm run dev --workspace rule-loom-ui-v2
```

Open <http://localhost:4173>, find **Browser simulator** in the inspector rail, choose **Load example**, and then choose **Run safely**. The first run boots the WebContainer; later runs reuse it.

After rebuilding a Docker image that changes the simulator, hard-refresh the editor so the browser does not retain an older hashed JavaScript asset or WebContainer worker.

WebContainers require `SharedArrayBuffer` and cross-origin isolation. The Vite development/preview servers and the RuleLoom orchestrator set the required `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` headers. Production hosting must preserve those headers and use HTTPS. Chromium-based desktop browsers provide the most complete support. Browser privacy settings that block third-party storage or service workers may also block WebContainers.

- <https://webcontainers.io/guides/quickstart>
- <https://webcontainers.io/guides/configuring-headers>
- <https://webcontainers.io/guides/browser-support>

## Compatibility boundary

| Capability | Browser demo |
| --- | --- |
| RuleLoom engine and recorder traces | Supported |
| Built-in pure core closures | Supported |
| YAML flow closures | Supported |
| `set-state` and `respond` template closures | Supported |
| HTTP/scheduler/other inputs | Not initialized; seed equivalent state manually |
| Network/database/filesystem/message/process closures | Blocked unless a bundled closure supplies a safe simulator |
| `core.runner-call` | Blocked by simulation policy |
| Arbitrary module closures | Not mounted |
| External plugins | Not mounted in the initial demo |
| Prisma/orchestrator persistence | Not included; the demo is tab-scoped |

### Repository plugin review

The current repository plugins divide cleanly at the simulation boundary:

| Plugin | Current browser-demo result | Reason |
| --- | --- | --- |
| `rule-loom-core` | Bundled; all pure closures run | `core.runner-call` is the exception and fails closed because it declares `network` |
| AI, OpenAI, Google, Notion, S3, Slack | Not bundled; closure references fail validation | Their closures declare `network` and currently provide no simulator |
| HTTP | Input not initialized; `http.request` unavailable | The input owns a server and the closure declares `network` |
| MQTT | Input not initialized; publish unavailable | Publish declares `message` and `network` |
| MySQL, PostgreSQL | Unavailable | Query closures declare `database` and `network`; database drivers are not part of the demo |
| Scheduler, WebSocket | Inputs not initialized | The initial demo executes a selected flow directly from seeded state |

There are currently no external repository plugins with pure closures or explicit simulation handlers to add safely. The next plugin milestone should define a browser bundle entry plus simulator implementations, rather than enabling production transports in the tab.

The process running in the WebContainer uses the repository's real engine, core closure implementations, validation, and recorder. It does not maintain a second JavaScript evaluator. The editor exchanges framed messages with that process over WebContainer stdin/stdout, so simulations do not depend on a cross-origin preview-server URL. A Vite build plugin bundles the runtime into an on-demand asset; it does not emit JavaScript into `src/`.

## Security model

The demo always invokes `engine.simulate()`. Closure capability metadata remains authoritative: pure closures run, closures with an explicit simulator may use it, and unmocked side effects fail closed. Compatibility warnings in the panel explain ignored inputs and unavailable plugins.

WebContainers cannot load native Node.js addons unless an alternative implementation is available in JavaScript or WebAssembly. That excludes several database and system-level packages even if their source is otherwise mountable: <https://webcontainers.io/guides/troubleshooting#cannot-load-native-addon-error>.

## Follow-up

- Add input-specific state builders so users do not have to hand-author input-shaped JSON.
- Allow explicitly browser-compatible plugin bundles to register closures in the runtime.
- Connect recorder events to canvas highlighting and a richer timeline.
- Optionally persist browser-only drafts in IndexedDB.
