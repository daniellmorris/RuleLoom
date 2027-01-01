# Browser simulator

The editor runs the Rust flow engine as WebAssembly in a dedicated browser
worker. The worker receives the current YAML, selected flow, and initial
state. It returns the final state and up to 250 timing and error trace events. Mock state stays in the worker. For GitHub YAML plugins, the editor sends only the plugin source specification to the orchestrator, which resolves the ref and verifies any configured archive digest.

## Try it online

The [RuleLoom demo](https://daniellmorris.com/ruleloom/demo/) opens a service health
runner with two HTTP routes and a reusable triage closure.

1. In **Simulator**, run `triage-fleet` to classify four sample service checks.
   The run covers normal service, high latency, an outage, and a maintenance window.
2. Change `request.body.thresholdMs` from `300` to `800` and run again.
   The checkout check moves from degraded to healthy. To supply your own batch,
   add a `request.body.services` array of service check objects.
3. Run `triage-service` to classify the single check in `request.body.service`.
   Set its `reachable` field to `false` to see the paging decision, then add
   `"maintenance": true` to suppress it.
4. Open **Dashboards → Fleet health** to see the deployed flow’s output as a table.
   Change the workflow in the editor and use **Deploy** to try it on the mock runner.

The actions describe what an operator would do. The demo runs with sample data,
and reloading restores the example runner. Use the
[standalone triage runner](service-health-triage.md) to classify reports from a real monitor.

## Build and run

Install a Rust toolchain with the browser target and the matching binding
generator:

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130 --locked
npm run dev --workspace rule-loom-editor
```

Open <http://localhost:4173>, choose **Load example** in **Browser
simulator**, then choose **Run safely**. The first run loads the WASM asset.
The editor build generates it automatically and Vite serves it with the
other hashed assets. The Docker build generates it in a Rust build stage.
Standard browsers with WebAssembly and module workers can run it. Serving the
WASM asset with `application/wasm` enables streaming initialization.

## Simulation scope

- Core and inline YAML flow or template closures run locally. The editor also
  runs GitHub plugins that point directly to a declarative YAML closure file.
  Run the Rust orchestrator to resolve those plugins. The editor dev server
  proxies simulation plugin requests to port 4100.
- In runner admin, open **Builder (beta) → Simulation** to run a saved runner
  flow or a connected canvas draft. Define new branch paths in runner YAML.
- Seeded JSON represents mock inputs. For an HTTP flow, put the mock body in
  `request.body` under **Initial state (JSON)**.
- Input listeners do not start. Native plugins, local plugin files, live
  services, and configured secrets are unavailable in the browser.
- A network-capable closure such as `core.runner-call` is blocked. Failed
  runs show any trace events recorded before the error.
- Simulations have a 15-second worker deadline. The next run starts a new
  worker if the previous one timed out.

## Tests

```sh
npm run test:integration -- tests/integration/browser-demo-runtime.integration.spec.ts
```

The fixtures cover both HTTP-response branches, a batch flow with an inline
closure, a date calculation with a declarative response, and a blocked
network closure.
