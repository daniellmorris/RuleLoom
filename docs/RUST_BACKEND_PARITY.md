# Rust backend coverage

RuleLoom ships a single native Rust backend. The React editor uses a WASM
build of the same flow engine for mock-input simulation.

Contract tests are under `rust-backend/tests`. Loopback test harnesses use
Node.js to run fixtures and mock services. They invoke the Rust executable
and assert request and response contracts without starting a JavaScript
RuleLoom server.

| Area | Coverage |
| --- | --- |
| Core and YAML | Aliases, branching, templates, inline calls, simulation and recorded YAML tests |
| Plugins | Bundled registration, declarative closures, and GitHub ref refresh, pinned archives and integrity verification |
| HTTP and orchestration | Routes, forms, CORS, validation, persistence across restart, and static UI assets |
| Async inputs | Scheduler, WebSocket, and MQTT in standalone and mounted runners |
| Providers | OpenAI tools, Google, Slack, Notion, S3, notifications and opt-in database fixtures |
| Frontend | Native Rust WASM fixtures and editor tests |

`npm run check` builds both UIs and runs the frontend and Rust suites.
For a disposable MQTT broker, set `RULELOOM_TEST_MQTT`. To test against local
databases, set `RULELOOM_TEST_POSTGRES` and `RULELOOM_TEST_MYSQL` and run:

```sh
cargo test --locked --manifest-path rust-backend/Cargo.toml --test providers database_query_contracts -- --ignored
```

Provider loopback checks use local fixtures. Other notification schemes, SDK
retry timing, and uncommon database result types have narrower coverage.
