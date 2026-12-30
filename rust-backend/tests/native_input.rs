#![cfg(any(target_os = "linux", target_os = "macos"))]

use rule_loom_backend::{Closure, Handler, NativePlugins, Runner};
use std::{path::Path, process::Command, sync::Mutex, time::Duration};

static EVENT: Mutex<Option<serde_json::Value>> = Mutex::new(None);

fn compile(directory: &Path, name: &str, version: u32) {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let output = directory.join(format!("lib{name}{}", std::env::consts::DLL_SUFFIX));
    let result = Command::new("cc")
        .args(["-shared", "-fPIC", "-std=c11", "-o"])
        .arg(output)
        .arg(format!("-DFIXTURE_VERSION={version}"))
        .arg("-I")
        .arg(manifest.join("native-input-abi/include"))
        .arg(manifest.join("tests/fixtures/native_input_v1.c"))
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}

#[test]
fn stock_runner_loads_c_plugin_runs_flow_stops_and_rejects_wrong_version() {
    let directory = tempfile::tempdir().unwrap();
    compile(directory.path(), "fixture", 1);
    compile(directory.path(), "bad_version", 2);
    let stop_file = directory.path().join("stopped");
    let config = directory.path().join("runner.yaml");
    let path = serde_json::to_string(stop_file.to_str().unwrap()).unwrap();
    let fixture_manifest = directory.path().join("ruleloom.manifest.yaml");
    std::fs::write(&fixture_manifest, "name: test-sink\n").unwrap();
    let manifest = serde_json::to_string(fixture_manifest.to_str().unwrap()).unwrap();
    let yaml = format!(
        r#"
plugins:
  - source: file
    path: {manifest}
  - source: native
    name: fixture
inputs:
  - type: fixture
    stopFile: {path}
    triggers:
      - flow: fixture-flow
flows:
  - name: fixture-flow
    steps:
      - closure: test.capture
"#
    );
    std::fs::write(&config, &yaml).unwrap();

    let mut plugins = NativePlugins::bundled();
    plugins
        .insert("test-sink".into(), |registry| {
            registry.register(Closure {
                name: "test.capture".into(),
                namespace: None,
                aliases: Vec::new(),
                literal_parameters: Vec::new(),
                implicit_fields: Vec::new(),
                capabilities: None,
                handler: Handler::sync(|_, _, _, runtime| {
                    *EVENT.lock().unwrap() = runtime.get("nativeInput").cloned();
                    Ok(None)
                }),
                simulate: None,
            })
        })
        .unwrap();

    // This executable contains a single test, so the environment setting is isolated.
    std::env::set_var("RULELOOM_NATIVE_INPUT_DIR", directory.path());
    let preview = Runner::bind_with_plugins(&config, &plugins).unwrap();
    drop(preview);
    assert!(EVENT.lock().unwrap().is_none());
    assert_eq!(std::fs::read_to_string(&stop_file).unwrap(), "stopped");
    std::fs::remove_file(&stop_file).unwrap();

    let runner = Runner::bind_with_plugins(&config, &plugins).unwrap();
    let (shutdown, stopped) = tokio::sync::oneshot::channel();
    let server = std::thread::spawn(move || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(runner.serve(async {
                let _ = stopped.await;
            }))
            .unwrap();
    });
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let event = loop {
        if let Some(event) = EVENT.lock().unwrap().take() {
            break event;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "fixture flow did not execute"
        );
        std::thread::sleep(Duration::from_millis(10));
    };
    assert_eq!(
        event,
        serde_json::json!({
            "type": "fixture",
            "event": {"message": "loaded", "count": 42, "ready": true}
        })
    );
    shutdown.send(()).unwrap();
    server.join().unwrap();
    assert_eq!(std::fs::read_to_string(stop_file).unwrap(), "stopped");

    std::fs::write(
        &config,
        yaml.replace("name: fixture\n", "name: bad_version\n"),
    )
    .unwrap();
    let result = Runner::bind_with_plugins(&config, &plugins);
    std::env::remove_var("RULELOOM_NATIVE_INPUT_DIR");
    match result {
        Err(error) => assert!(error.contains("incompatible ABI version"), "{error}"),
        Ok(_) => panic!("runner accepted an incompatible ABI version"),
    }
}
