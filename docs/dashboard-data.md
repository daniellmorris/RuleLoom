# Troubleshoot dashboard data

A flow-backed widget calls the runner’s HTTP execution endpoint. If the widget
shows **Dashboard data request failed (401)**, review the widget’s flow endpoint
URL and make sure it reaches the intended runner. Check that the runner’s
[HTTP input](CONFIGURATION.md#type-http) enables `runnerEndpoint` and that
the widget’s flow is listed in `allowedFlows` when configured.

- **Runner token.** Enter the configured token in **Dashboard runner token**.
  The dashboard sends it as a Bearer token. If the runner reads the token from
  an environment variable, use the value configured on the running server.
- **Admin session.** For an orchestrator-mounted runner configured with
  `allowAdminSession: true`, sign in to the same RuleLoom instance and use the
  same-origin endpoint `/<runner-base>/__ruleloom/run`. This mode requires a
  nonempty `allowedFlows` list. Allow only read-only dashboard and query flows.

If the request succeeds and the widget still has no data, check that the flow
returns the expected fields. When the source specifies a result path, the
dashboard looks for that path in the runner’s execution response.
