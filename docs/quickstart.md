# Run your first workflow

Use the sample stack to send JSON to a RuleLoom workflow and inspect the result.
You need Git, Docker with Compose, and curl.

```sh
git clone https://github.com/daniellmorris/RuleLoom.git
cd RuleLoom
docker compose up --build -d orchestrator
```

Once the orchestrator is ready, check its health and send an echo request.

```sh
curl -fsS http://127.0.0.1:4100/__ruleloom/health
curl -fsS http://127.0.0.1:4100/echo \
  -H 'Content-Type: application/json' -d '{"message":"hello"}'
```

The echo workflow returns `{"received":{"message":"hello"}}`. In the
[sample runner YAML](https://github.com/daniellmorris/RuleLoom/blob/main/docker/runner.yaml),
the HTTP input maps `POST /echo` to the `echo-request` flow. The flow uses
`core.respond` to return the incoming request body.

Open <http://127.0.0.1:4100> and select **Runners** to see the example runner.
To try another flow, [simulate it in the browser](BROWSER_SIMULATOR.md) or
[deploy your changes](deployment.md).

Stop the example with `docker compose stop orchestrator`. Runner data stays in
the Compose volume.
