use rule_loom_backend::{Closure, Handler, NativePlugins, Registry, Runner};
use serde_json::{json, Value};
use std::path::Path;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_modules_can_serve_runner_flows() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let directory = tempfile::tempdir().unwrap();
    let mut plugins = NativePlugins::bundled();
    let modules = root.join("tests/integration/modules");
    plugins
        .insert_module(&modules.join("custom-closures"), "default", discount)
        .unwrap();
    plugins
        .insert_module(&modules.join("call-inline-closures"), "default", formatting)
        .unwrap();
    for (fixture, route, input, body) in [
        (
            "module.yaml",
            "/module",
            json!({"amount": 100, "rate": 0.2}),
            json!({"total": 80}),
        ),
        (
            "call-inline.yaml",
            "/format",
            json!({"id": "O-1", "total": 99}),
            json!({"message": "Order O-1 total 99"}),
        ),
    ] {
        let source = std::fs::read_to_string(root.join("tests/integration/configs").join(fixture))
            .unwrap()
            .replace(
                "../../../plugins/",
                &format!("{}/", root.join("plugins").display()),
            )
            .replace("../modules/", &format!("{}/", modules.display()))
            .replace("config: {}", "config: {port: 0}");
        let path = directory.path().join(fixture);
        std::fs::write(&path, source).unwrap();
        let expected = json!({"status": 200, "body": body});
        let runner = Runner::bind_with_plugins(&path, &plugins).unwrap();
        let port = runner.addresses().unwrap()[0].port();
        let (stop, stopped) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(runner.serve(async {
            let _ = stopped.await;
        }));
        let response = reqwest::Client::new()
            .post(format!("http://127.0.0.1:{port}{route}"))
            .header("content-type", "application/json")
            .body(input.to_string())
            .send()
            .await
            .unwrap();
        let status = response.status().as_u16();
        let body: Value = serde_json::from_str(&response.text().await.unwrap()).unwrap();
        stop.send(()).unwrap();
        task.await.unwrap().unwrap();
        assert_eq!(json!({"status": status, "body": body}), expected);
    }
}

fn discount(_: &Value, registry: &mut Registry) -> Result<(), String> {
    native(
        registry,
        "compute-discount",
        Handler::sync(|_, state, parameters, _| {
            let amount = parameters.unwrap()["amount"].as_f64().unwrap();
            let rate = parameters
                .unwrap()
                .get("rate")
                .and_then(Value::as_f64)
                .unwrap_or(0.1);
            let total = json!((amount - amount * rate) as i64);
            state.insert("discountedTotal".into(), total.clone());
            Ok(Some(total))
        }),
    )
}

fn formatting(_: &Value, registry: &mut Registry) -> Result<(), String> {
    native(
        registry,
        "format-total",
        Handler::sync(|_, _, parameters, _| {
            let value = parameters.unwrap()["total"].as_f64().unwrap();
            Ok(Some(json!({"formatted": format!("${value:.2}")})))
        }),
    )?;
    native(
        registry,
        "format-message",
        Handler::sync(|_, _, parameters, _| {
            let parameters = parameters.unwrap();
            Ok(Some(json!(format!(
                "Order {} total {}",
                parameters["id"].as_str().unwrap(),
                parameters["total"]
            ))))
        }),
    )
}

fn native(registry: &mut Registry, name: &str, handler: Handler) -> Result<(), String> {
    registry.register(Closure {
        name: name.to_owned(),
        namespace: None,
        aliases: Vec::new(),
        literal_parameters: Vec::new(),
        implicit_fields: Vec::new(),
        capabilities: None,
        handler,
        simulate: None,
    })
}

#[test]
fn native_input_startup_cleans_up_previous_inputs_in_reverse_order() {
    use rule_loom_backend::{InitializedInput, Object};
    use std::sync::Mutex;
    static CLEANUPS: Mutex<Vec<&str>> = Mutex::new(Vec::new());

    let directory = tempfile::tempdir().unwrap();
    std::fs::write(
        directory.path().join("ruleloom.manifest.yaml"),
        "version: 1\nname: lifecycle-fixture\n",
    )
    .unwrap();
    let path = directory.path().join("runner.yaml");
    std::fs::write(
        &path,
        r#"
plugins:
  - source: file
    path: .
flows:
  - name: unused
    steps: []
inputs:
  - type: first
    triggers: [{flow: unused}]
  - type: second
    triggers: [{flow: unused}]
  - type: failing
    triggers: [{flow: unused}]
"#,
    )
    .unwrap();
    let mut plugins = NativePlugins::bundled();
    plugins
        .insert("lifecycle-fixture".into(), |registry| {
            registry.register_input_initializer("first", |_, context| {
                assert!(context.namespace.is_none());
                Ok(InitializedInput {
                    services: Object::new(),
                    cleanup: Some(Box::new(|| CLEANUPS.lock().unwrap().push("first"))),
                })
            })?;
            registry.register_input_initializer("second", |_, _| {
                Ok(InitializedInput {
                    services: Object::new(),
                    cleanup: Some(Box::new(|| CLEANUPS.lock().unwrap().push("second"))),
                })
            })?;
            registry.register_input_initializer("failing", |_, _| Err("startup failed".into()))
        })
        .unwrap();

    let failure = match Runner::bind_with_plugins(&path, &plugins) {
        Err(failure) => failure,
        Ok(_) => panic!("runner startup should fail"),
    };
    assert_eq!(failure, "startup failed");
    assert_eq!(*CLEANUPS.lock().unwrap(), ["second", "first"]);
}
