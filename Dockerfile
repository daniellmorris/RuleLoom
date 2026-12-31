# syntax=docker/dockerfile:1

FROM rust:1.100.1-bookworm AS rust-sources
WORKDIR /app
ENV CARGO_BUILD_JOBS=2
COPY rust-backend ./rust-backend

FROM rust-sources AS wasm
RUN rustup target add wasm32-unknown-unknown \
  && cargo install wasm-bindgen-cli --version 0.2.130 --locked
RUN cargo build --locked --manifest-path rust-backend/Cargo.toml --lib --release --target wasm32-unknown-unknown \
  && wasm-bindgen --target web --out-dir /wasm --out-name ruleloom \
    rust-backend/target/wasm32-unknown-unknown/release/rule_loom_backend.wasm

FROM rust-sources AS backend
RUN cargo build --locked --manifest-path rust-backend/Cargo.toml --release --bin rule-loom-backend

FROM node:20-bookworm-slim AS build
WORKDIR /app
ENV CI=true
COPY . .
COPY --from=wasm /wasm /app/packages/rule-loom-editor/generated/wasm
RUN npm ci
RUN RULELOOM_PREBUILT_WASM=1 npm run build

FROM debian:bookworm-slim AS runner
WORKDIR /app
ENV PORT=4100 \
    RULE_LOOM_STORAGE_DRIVER=file \
    RULE_LOOM_STORAGE_DIR=/app/workspace \
    RULELOOM_PLUGIN_CACHE_DIR=/app/workspace/plugin-cache
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl libpcap0.8 \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /app/workspace
COPY --from=backend /app/rust-backend/target/release/rule-loom-backend /usr/local/bin/rule-loom-backend
COPY --from=build /app/packages/rule-loom-editor/dist /app/packages/rule-loom-editor/dist
COPY plugins /app/plugins
COPY docker/orchestrator.yaml docker/runner.yaml /app/config/
EXPOSE 4100
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD host="${RULE_LOOM_BIND_HOST:-127.0.0.1}"; \
    case "$host" in 0.0.0.0) host=127.0.0.1 ;; ::) host="[::1]" ;; *:*) host="[$host]" ;; esac; \
    curl --noproxy '*' -fsS "http://$host:${PORT}/__ruleloom/health" >/dev/null

ENTRYPOINT ["rule-loom-backend"]
CMD ["orchestrate", "/app/config/orchestrator.yaml"]
