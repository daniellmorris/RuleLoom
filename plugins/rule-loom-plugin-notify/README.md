# RuleLoom notifications

Add the notification plugin to a runner config and call `notify.send`:

```yaml
version: 1
plugins:
  - source: file
    path: ./plugins/rule-loom-plugin-notify
flows:
  - name: notify
    steps:
      - closure: notify.send
        parameters:
          urls: [jsons://hooks.example.com/build]
          title: Build complete
          body: All checks passed.
          type: success
```

Mercurio delivers Apprise-style URLs from the Rust process. Use a non-empty
`urls` list and a string `body`. The optional `type` defaults to `info`.
Supported schemes and provider-specific URL options are listed in the
[Mercurio documentation](https://docs.rs/mercurio/latest/mercurio/).

The plugin validates destinations before sending and reports failure positions
starting at one. A successful step reports `sent` and the number of
`destinations`. Simulation blocks delivery. Keep URLs containing credentials in
runner secrets.

Local regression fixtures cover JSON, form and XML webhooks, Gotify, ntfy,
Bark, Mattermost, Signal, Home Assistant, Kodi, GoAlert, OneBot and Apprise API.
