# Integration fixtures

Vitest runs the browser WASM and YAML editor integration tests. Rust's native
backend contract tests reuse the YAML files in `configs/`.

```sh
npm run check
```

See [backend coverage](../../docs/RUST_BACKEND_PARITY.md) for the optional
database and MQTT fixtures.
