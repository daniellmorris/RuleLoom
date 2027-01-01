# Orchestrator HTTP API

The orchestrator serves its management API under `/api`. The
[OpenAPI specification](openapi.yaml) describes the request and response formats.
For routes that require a signed-in administrator, see
[admin sign-in](CONFIGURATION.md#admin-sign-in).

Workflow input routes and a runner’s optional execution endpoint are configured
in the [runner YAML](CONFIGURATION.md#type-http).
