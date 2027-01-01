# Deploy and roll back a runner

Open **Runners** to add a runner, check its health, and inspect registered
routes and scheduled jobs. Choose whether the runner uses YAML from the editor
or a configuration path on the orchestrator host. A containerized orchestrator
resolves server paths inside its container.

1. Open **Editor**, make your changes, and select **Deploy**.
2. Select the target runner. Review the YAML diff and any resolved GitHub commits.
3. Apply the release. Check runner health and exercise the affected input.
4. To restore a prior revision, open the runner’s **Release history**, preview
   the rollback, and apply it.

See [runner releases](CONFIGURATION.md#runner-releases) for persistence and
[admin sign-in](CONFIGURATION.md#admin-sign-in) for management access. Set a
unique `RULE_LOOM_RUNNER_TOKEN` before exposing the sample runner endpoint
outside local development.

To start a runner with its own listeners independently of the management UI,
run `rule-loom-backend serve path/to/runner.yaml`.
