# Triage service health reports

Use the [service health runner](https://github.com/daniellmorris/RuleLoom/blob/main/examples/configs/service-health-triage.yaml)
to turn checks from an existing monitor or scheduled probe into consistent
decisions. Maintenance windows suppress paging, unreachable services get
a critical decision, and slow services go to an investigation queue. Your
caller can use the returned status and action to route an incident.

## Start the runner

From a RuleLoom checkout, set an access token in your service environment.
For a local test, generate a temporary token and start the standalone runner.

```sh
export RULE_LOOM_TRIAGE_TOKEN="$(openssl rand -hex 32)"
rule-loom-backend serve examples/configs/service-health-triage.yaml
```

The listener binds to loopback on port 4310. `GET /healthz` checks the listener.
If reports arrive from another host, terminate TLS at an authenticated reverse
proxy and keep the runner listener private. In production, inject the token
through your deployment's secret store.

## Send reports from a monitor

Call `POST /__ruleloom/run` with the Bearer token. Pass reports under
`state.request.body.services`. Each report supplies a service name, a Boolean
`reachable`, the measured `latencyMs` (or `null` when unreachable), and an
optional Boolean `maintenance`. The batch defaults to a 300 ms latency
threshold. Pass a positive `thresholdMs` in the same request body to override it.

```sh
curl --fail-with-body http://127.0.0.1:4310/__ruleloom/run \
  -H "Authorization: Bearer $RULE_LOOM_TRIAGE_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary @- <<'JSON'
{
  "flow": "triage-fleet",
  "state": {
    "request": {
      "body": {
        "services": [
          {"service": "checkout", "reachable": true, "latencyMs": 640},
          {"service": "payments", "reachable": false, "latencyMs": null}
        ]
      }
    }
  }
}
JSON
```

Read `state.response.body.rows` for the decisions. This batch returns
`degraded` for checkout and `critical` for payments. Route `critical` rows to
your paging system, and use `degraded` rows for follow-up. Keep deduplication
and incident state in the receiving alerting system. Use `triage-service` and
`state.request.body.service` to get a decision for a single check.

Check both the HTTP response and `state.response.status` in an integration.
For example, a missing or empty batch returns a flow-level status of `422`.
A check without a Boolean reachability value returns `unknown`.

The [browser demo](https://daniellmorris.com/ruleloom/demo/) runs the same
classification flows in WebAssembly. Its sample reports and dashboard stay in
the browser.
