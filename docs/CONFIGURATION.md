# RuleLoom Configuration How-To

Set `RULE_LOOM_BIND_HOST` to an IPv4 or IPv6 address to control where the
orchestrator listens. The default is `0.0.0.0`. The Docker health check
uses the same address, so a host-networked orchestrator can capture LAN
traffic and serve HTTP on a dedicated interface.

This guide walks through the YAML schema understood by the Rust runner. It is designed to be precise enough for AI tooling (or humans) to generate valid configs.

> **Orchestrator storage:** The orchestrator stores runner documents in a portable file workspace by default. Its `storage.driver` can be `file`, `memory`, or `sqlite`. For SQLite, set `storage.databaseUrl` or `RULE_LOOM_DATABASE_URL` to a `file:` URL. The schema is initialized automatically.

## Top-Level Structure

```yaml
version: 1                # optional; defaults to 1
namespace: orders         # optional runner route namespace
logger:                   # optional
  level: info | debug | ...
plugins:                  # optional; defaults to []
  - source: github
    repo: daniellmorris/RuleLoom
    ref: main
    path: plugins/rule-loom-plugin-http
inputs:                   # optional; defaults to []
  - type: http            # HTTP input
    config:
      basePath: /api      # optional prefix for all routes
      bodyLimit: 1mb      # optional (string or number) for JSON/body parsers
      corsOrigins: http://localhost
      corsMethods: GET, POST
      corsAllowedHeaders: Authorization, Content-Type
      runnerEndpoint:     # disabled unless explicitly enabled
        enabled: true
        token: "${secrets.RUNNER_TOKEN}"
        allowedFlows: [dashboard-data]
        allowAdminSession: true  # optional for mounted, same-origin dashboards
        allowSimulation: false
        maxTraceEvents: 1000
        maxCallDepth: 8
    triggers:
      - method: get | post | put | patch | delete (defaults to post)
        path: /example
        flow: flow-name   # name of a flow defined below
        respondWith:      # optional static response if the flow does not set state.response
          status: 202
          headers:
            x-static: value
          body: {}
  - type: scheduler       # scheduler jobs
    triggers:
      - name: heartbeat
        flow: flow-name
        interval: "1m"
  - type: mqtt            # MQTT input (plugin)
    config:
      url: mqtt://localhost:1883
    triggers:
      - topic: sensors/+
        flow: flow-name
        json: true
  - type: websocket       # WebSocket input (plugin)
    config:
      url: wss://example.com/ws
    triggers:
      - flow: flow-name
        json: true
closures:                 # optional; defaults to []
  - type: template | module | flow
flows:                    # required; ≥1 flow definition
  - name: flow-name
    description: optional
    steps: [...]          # see step definitions below
```

Inputs describe how events enter the runner. Inputs are registered by plugins, so the available `type:` values depend on which plugins you load. The built-in plugins in this repo currently provide `http`, `scheduler`, `mqtt`, and `websocket`.

Plugins load before validation so custom closures/inputs are available to the schema. You can also ship “safe” config-only plugins (no JS) by pointing a plugin at a YAML/JSON file that contains just a `closures:` array (or is itself an array of closures):

```yaml
plugins:
  - source: config
    path: ./plugins/sanitized-closures.yaml
```

The runner parses and registers those closures as if they were inline, without executing arbitrary code.

### Plugin sources

Plugins can be loaded from these sources:

- `file` – local path to a plugin directory or file.
- `github` – GitHub repo + ref (branch/tag/commit) + optional path.
- `npm` / `store` – find a local manifest by package name. This does not install packages or enforce versions.
- `config` – YAML/JSON with `closures:` (safe, no JS).
- `native` – operator-installed shared-library input using the [RuleLoom native input ABI](https://github.com/daniellmorris/RuleLoom/blob/main/rust-backend/native-input-abi/README.md).
- `github-release` – fetch a pinned shared-library input from an allowlisted GitHub Release.

Example GitHub plugin spec:

```yaml
plugins:
  - source: github
    repo: daniellmorris/RuleLoom
    ref: main
    path: plugins/rule-loom-plugin-http
    name: HTTP Input & Closures
```

GitHub plugins can point `path` at a YAML file with a top-level closure list or a `closures:` mapping. Native plugins use `ruleloom.manifest.yaml` to select a Rust registration already compiled into the host. The loader does not run checkout build commands.

For branch and tag refs, the loader checks the current commit, fetches a new archive when the ref moves, and uses the previous checkout if the ref lookup is unavailable. A full 40-character commit needs no ref lookup. Set `integrity` to `sha256-<hex>` for the compressed GitHub codeload archive of the configured ref. The archive must pass verification before extraction, and a cached archive must satisfy any requested digest.

The loader caches verified checkouts under `~/.rule-loom/plugins/rust-github`. Set `RULELOOM_PLUGIN_CACHE_DIR` to change the cache root. Archives may contain regular files and directories.

### Native inputs from GitHub Releases

Set `RULELOOM_NATIVE_GITHUB_REPOS` on the runner to a comma-separated list of
trusted `owner/repo` names. An allowlisted repository can supply code that
executes inside the runner, including during config validation. For a private
repository, set `RULELOOM_GITHUB_TOKEN` on the runner to a token with read
access to its contents. The token is used only with the GitHub API.

```yaml
plugins:
  - source: github-release
    repo: owner/native-input
    tag: v1.2.3
    name: native-input
    integrity:
      x86_64-unknown-linux-gnu: sha256-<64 hexadecimal digits>
      aarch64-apple-darwin: sha256-<64 hexadecimal digits>
```

The runner selects the checksum for its build target. The corresponding
asset name is `<name>-<target>.so` on Linux GNU, `<name>-<target>.dylib` on
macOS, or `<name>-<target>.dll` on Windows MSVC. The v1 loader recognizes
x86-64 and ARM64 assets for these targets. The library and its dependencies
must match the runner's runtime environment.

The runner downloads at most 128 MiB over HTTPS, verifies the pinned checksum,
and caches the library under `rust-native-releases` in the plugin cache.
Keep this cache writable only by the runner's trusted operator. The runner
rechecks the digest and native ABI on every load. A valid cached copy works
offline without the token. Update both the tag and the target checksums when
moving to a new release.

### Plugin repositories (rule-loom-editor catalog)

`rule-loom-editor` can load plugin catalogs from `ruleloom.plugins.yaml` / `.json` files hosted at a URL. Each entry points at a plugin manifest URL, and relative paths are resolved against the catalog URL.

```yaml
version: 1
repo:
  name: "RuleLoom Local Workspace"
  description: "Local plugin catalog for this monorepo."
plugins:
  - id: core
    name: "RuleLoom Core"
    description: "Core closures and init input."
    manifest: plugins/rule-loom-core/ruleloom.manifest.yaml
  - id: http
    name: "HTTP Input & Closures"
    description: "HTTP input plugin."
    manifest: plugins/rule-loom-plugin-http/ruleloom.manifest.yaml
```

When the manifest URL is hosted on `raw.githubusercontent.com`, the UI can derive a GitHub plugin spec automatically and add it to the runner config (`source: github`, with `repo/ref/path`). Non-GitHub hosts still load manifests for catalog display, but won’t auto-generate GitHub specs.

Use an explicit `github` mapping when the ref contains a slash, the runner
loads a YAML file, or the archive has a configured digest. The `manifest`
URL supplies editor metadata. The GitHub mapping is exported to runner YAML.

```yaml
plugins:
  - id: reusable
    name: Reusable closures
    manifest: ./closures.yaml
    github:
      repo: example/workflows
      ref: feature/demo
      path: plugins/closures.yaml
```

Add `integrity: sha256-<hex>` under `github` to check the archive against a
digest. The admin action **Refresh GitHub plugins** checks branch and tag refs and
opens a release preview for the saved runner configuration. If archive verification fails,
the currently running configuration remains active.

### Runner releases

Use **Edit → Preview changes** in runner admin to validate a candidate and
review the YAML, mount path, and resolved GitHub commits. **Apply release**
checks that the active release and the previewed candidate still match. If a
branch moves during review, request a fresh preview.

**Release history** keeps the latest ten applied snapshots, including the
active one. Preview a rollback before applying it as a new release. File and
SQLite storage retain release history across restart. Keep the GitHub plugin
cache alongside the runner storage to restore the exact verified archives.
Docker stores that cache under the workspace volume by default. Release
history captures runner YAML and GitHub archives. Files referenced outside
GitHub, environment variables, external services, and local plugin binaries
remain external dependencies.

## Standalone projects with multiple YAML files

Start the project with `rule-loom-backend serve path/to/runner.yaml`. The
runner loads the files listed under `files` in order. Paths are relative to
the root file and must stay inside its directory.

`runner.yaml`:

```yaml
version: 1
files:
  - flows/lights.yaml
  - flows/alerts.yaml
plugins:
  - { source: npm, name: rule-loom-core }
  - { source: npm, name: rule-loom-plugin-http }
inputs:
  - type: http
    id: web
    config: { host: 127.0.0.1, port: 3000, basePath: /api }
```

`flows/lights.yaml`:

```yaml
flows:
  - name: lights
    steps:
      - closure: core.respond
        parameters: { body: lights }
httpRoutes:
  web:
    - { method: POST, path: /lights, flow: lights }
```

`flows/alerts.yaml` can add another route under `httpRoutes.web`. Both files
use the same socket and listener settings. Routes can share a path when
their methods differ. Duplicate method and effective route patterns on one
socket fail before any input starts. Diagnostics name both source files.
Distinct listener addresses or ports allow independent sockets. The HTTP
host defaults to `0.0.0.0`. Use a loopback address to keep a listener local.

Included files can contain `flows`, declarative `closures`, `inputs`, and
`httpRoutes`. Keep global settings, plugins, secrets, module closures,
and shared listener definitions in the root. Existing single-file configs
use the same command. Managed releases store a single YAML snapshot.

In the editor, use **Open project folder** to link a folder with a
`runner.yaml` or `runner.yml` and its listed YAML files. Edit or simulate
the assembled project as usual. **Save project files** writes changed
files back to their original locations. The editor serializes edited YAML
from the graph, so comments and formatting in rewritten files can change.
Use **Import project folder** to work without write access and download
edited files individually.

## Admin sign-in

Set these environment variables on the RuleLoom management server to enable
one admin account.

| Variable | Value |
| --- | --- |
| `RULE_LOOM_ADMIN_USERNAME` | The admin's sign-in name |
| `RULE_LOOM_ADMIN_PASSWORD` | The admin's password |
| `RULE_LOOM_JWT_SECRET` | An independent random signing secret of at least 32 bytes |

Supply the password and signing secret through the deployment's private
environment configuration. For Docker secrets, set
`RULE_LOOM_ADMIN_PASSWORD_FILE` and `RULE_LOOM_JWT_SECRET_FILE` to the
mounted file paths in place of their corresponding value variables.
Open the editor over HTTPS to sign in. Local development can use a loopback address. RuleLoom checks
the signed JWT on protected requests and keeps it in an HttpOnly cookie
that expires after eight hours. Changing the signing secret invalidates
all existing sessions.

Codex and Claude Code use the same admin credentials. The RuleLoom connection
helper prompts for them in a terminal and saves only the expiring session
in a private local file. Rerun setup after it expires. If the hostname is
protected by Cloudflare Access, install `cloudflared` and run the helper with
`configure --cloudflare-access` to sign in through that gateway first. Remove the former
`auth.token` setting when migrating. A server with an old token setting
and no replacement admin login refuses to start. Mounted workflow endpoints
keep their own authentication settings.

## Edit YAML on a mounted server volume

Mount the source folder read-write in the management server. Set
`sourceFiles.directory` to the path **inside the container** and enable
admin sign-in.

```yaml
sourceFiles:
  directory: /configs
runners:
  - name: home
    config: /configs/runner.yaml
    basePath: /home
```

In **Runners**, select the runner and choose **Open server files**. Edit in
the canvas and click **Save server files** in **Import / Export**. RuleLoom
writes changed files in place. If the source changes on disk after you open
or save it, reopen the server files before saving or deploying. The source files can include the project root and
the relative YAML files it lists. Change the file list on the server.

Saving updates the source volume. **Deploy → Apply release** makes the
saved configuration live. Rollback restores a deployed snapshot while
retaining the current source files. For a managed multi-file project, use
one HTTP listener for the mounted runner. Run the project in standalone mode
to keep multiple HTTP listeners on separate sockets.

## `type: http`

- `config.basePath` – optional route prefix (defaults to `/`).
- `config.bodyLimit` – request-size limit (string like `1mb` or numeric byte value).
- `config.corsOrigins` / `config.corsMethods` / `config.corsAllowedHeaders` – optional CORS allowlists (string or array; comma-separated strings are accepted).
- `config.runnerEndpoint` – opt-in `POST /__ruleloom/run` endpoint. An enabled endpoint accepts a Bearer `token`. For an orchestrator-mounted runner, set `allowAdminSession: true` to also accept the existing RuleLoom admin sign-in cookie on same-origin requests. This mode requires a nonempty `allowedFlows` list. Choose only read-only dashboard and query flows. To use the sign-in session alone, omit `token`. Configure the dashboard's flow endpoint as the same-origin path `/<runner-base>/__ruleloom/run`. `allowUnauthenticated: true` is for isolated development and cannot be combined with `allowAdminSession`. `allowSimulation` controls remote simulation. Trace and call-depth limits bound chained requests.
- `triggers` – array of route descriptors:
  - `method` – HTTP verb (defaults to `post`).
  - `path` – route pattern, such as `/orders/:id`.
  - `flow` – flow name to execute.
  - `respondWith` – optional fallback response if the flow does not set `state.response`.

### `type: scheduler`

Described in detail below; groups scheduler job triggers.

> **Example:** `examples/configs/home-assistant-toggle.yaml` combines the scheduler input with the `http.request` closure from the HTTP plugin and an inline `type: flow` closure to toggle a Home Assistant switch via REST.

### `type: mqtt`

MQTT input provided by `rule-loom-plugin-mqtt`:

- `config.url` – broker URL (required).
- `config.username` / `config.password` / `config.clientId` – optional connection settings.
- `config.options` – additional MQTT client options.
- `triggers`:
  - `topic` – subscription topic (required).
  - `flow` – flow name to execute (required).
  - `qos` – 0/1/2.
  - `json` – parse payload as JSON when true.

### `type: websocket`

WebSocket input provided by `rule-loom-plugin-websocket`:

- `config.url` – WebSocket URL (required).
- `config.protocols` – optional subprotocol string/array.
- `config.headers` – optional handshake headers.
- `config.connectMessages` – optional array of messages to send after connect (objects are JSON-encoded).
- `config.reconnect` – reconnect on disconnect (default true).
- `config.reconnectIntervalMs` – reconnect delay (default 5000).
- `triggers`:
  - `flow` – flow name to execute (required).
  - `json` – parse inbound messages as JSON when true.

## Closure Entries

Every closure must declare a schema (aka signature) describing its parameters and outputs. The core plugin auto-registers the `core.*` utilities, and other plugins (e.g., HTTP, MQTT) register their own closures. Custom modules should return closures with a `signature` property so the runner can validate flow steps before execution. The orchestrator exposes `POST /api/runners/validate` for config checks.

Closures should declare `capabilities`: any combination of `pure`, `network`, `database`, `filesystem`, `message`, or `process`. Simulation treats omitted capabilities as unknown and blocks the closure unless it has an explicit `simulate` handler or a YAML test mock.

### `type: template`
Creates a closure from predefined templates.

- `set-state`: requires `target`, optional `value`, `merge` flag.
- `respond`: optional `status` (default `200`), `body`, `headers`.

```yaml
closures:
  - type: template
    template: set-state
    name: capture-request
    target: payload
```

### `type: module`
Selects a native registration supplied by an embedding Rust application through `NativePlugins::insert_module`. The module path and export identify the registration. The optional `config` object is passed to that registration.

```yaml
closures:
  - type: module
    module: ./my-closures
    export: default
    config:
      featureFlag: true
```

### `type: flow`
Defines a closure whose body is itself a miniature flow (inline steps). Useful for reuse or closure parameters that expect other closures.

```yaml
closures:
  - type: flow
    name: respond-success
    steps:
      - closure: core.respond
        parameters:
          status: 200
          body:
            ok: true
```

## Step Definitions

Steps are validated using the same schema whether they appear inside a top-level flow, a `type: flow` closure, or inline parameter arrays (functional parameters).

### Invoke Step

```yaml
- closure: core.assign           # required when not using branch syntax
  parameters:                    # optional; defaults to {}
    target: order
    value: "${request.body}"
  assign: saved-order            # optional; store return value under state[saved-order]
  mergeResult: true | false      # optional; merge object return values into state
  when:                          # optional condition (single or array)
    closure: core.truthy
    parameters:
      value: "${state.payload}"
```

### Branch Step (implicit)

A step is treated as a branch when it defines `cases` and omits `closure`. Each case contains a `when` condition and a nested `steps` array. An optional `otherwise` array runs if no case matches.

```yaml
- cases:
    - when:
        closure: core.equals
        parameters:
          left: "${state.order.type}"
          right: subscription
      steps:
        - closure: handle-subscription
  otherwise:
    - closure: handle-default
```

### Conditions (`when`)

The `when` field accepts either a single object or an array. Each condition is expressed as:

```yaml
when:
  - closure: core.greater-than
    parameters:
      left: "${state.order.total}"
      right: 100
  - closure: core.truthy
    parameters:
      value: "${state.order.items}"
```

All conditions must evaluate truthy for the step to run.

## Parameter Interpolation

- `${state.foo}` / `${runtime.bar}` / `${parameters.baz}` are replaced before the closure runs.
- Strings containing only `${...}` are coerced to the underlying value type (numbers, objects, arrays).
- Arrays and objects are processed recursively.

## `$call` Directive

Embed `$call` to inject the result of another closure (or inline steps) into parameters:

```yaml
parameters:
  summary:
    $call:
      name: format-summary
      parameters:
        total: "${state.order.total}"
```

or inline steps:

```yaml
parameters:
  summary:
    $call:
      steps:
        - closure: core.assign
          parameters:
            target: temp.summary
            value: "Total ${state.order.total}"
```

When `steps` are provided, the inline flow runs via `runtime.engine.runSteps` and returns the last result.

`$call` also accepts arrays (execute each entry and gather results) or nested objects.

## Functional Parameters (Inline Lambdas)

Some closures (e.g., `core.for-each`) expect raw step arrays. In YAML you can pass them directly as sibling fields:

```yaml
- closure: core.for-each
  collection: "${state.order.items}"
  steps:
    - closure: core.log
      parameters:
        message: "item ${state.currentItem}"
    - closure: core.assign
      parameters:
        target: "processed.${state.currentIndex}"
        value: "${state.currentItem}"
```

The engine skips interpolation on `steps` because the closure signature marks it as `flowSteps`.

## Scheduler Jobs

Declare scheduled jobs by adding a `type: scheduler` entry to `inputs`:

```yaml
inputs:
  - type: scheduler
    triggers:
      - name: heartbeat
        flow: heartbeat-flow
        interval: "1m"
        initialState:
          counter: 0
        runtime:
          source: scheduler
```

Job fields:

- `name` – unique identifier.
- `flow` – name of the flow to execute.
- `interval` / `cron` / `timeout` – scheduling hints; at least one must be provided. Durations accept strings such as `1s` or numbers in milliseconds. `timeout` represents a one-off delay.
- `initialState` – optional object cloned before each execution.
- `runtime` – merged into the execution runtime; the engine automatically adds `scheduler.job` and `scheduler.triggeredAt`.
- `enabled` – set to `false` to skip the job without removing it from the config.

Inspect scheduled jobs through `/api/runners/{id}/jobs` and run metrics through `/metrics`.

## Inline Flow Closures

`type: flow` closures can be invoked like normal closures in subsequent steps:

```yaml
closures:
  - type: flow
    name: enrich-order
    steps:
      - closure: core.assign
        parameters:
          target: metadata.total
          value: "${state.order.total}"

flows:
  - name: process-order
    steps:
      - closure: enrich-order
      - closure: core.respond
        parameters:
          status: 200
          body: "${state.metadata}"
```

## Putting It All Together

See [the sample HTTP runner](https://github.com/daniellmorris/RuleLoom/blob/main/docker/runner.yaml) and [integration fixtures](https://github.com/daniellmorris/RuleLoom/tree/main/tests/integration/configs) for runnable configs.

The runner schema is defined in [the Rust config module](https://github.com/daniellmorris/RuleLoom/blob/main/rust-backend/src/config.rs).
