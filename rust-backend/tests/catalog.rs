use rule_loom_backend::{load_flow_config, register_core, Closure, Engine, Object};
use serde_json::{json, Value};
use std::path::Path;
use std::process::Command;

#[test]
fn core_and_declarative_plugin_contract() {
    let expected: Value = serde_json::from_str(include_str!("expected/core.json")).unwrap();

    let mut engine = Engine::default();
    let registry = &mut engine.closures;
    registry
        .register(Closure {
            namespace: Some("parity".into()),
            aliases: vec!["check".into()],
            implicit_fields: vec!["probe".into()],
            capabilities: Some(vec!["network".into()]),
            simulate: Some(rule_loom_backend::Handler::sync(|_, _, _, _| {
                Ok(Some(json!("simulated")))
            })),
            ..closure("probe")
        })
        .unwrap();
    registry.register(closure("legacy")).unwrap();

    let aliases =
        ["parity.probe", "probe", "check"].map(|name| registry.get(name).unwrap().name.clone());
    let conflict = registry
        .register(Closure {
            aliases: vec!["check".into()],
            ..closure("other")
        })
        .unwrap_err();
    engine
        .register_flow("run".into(), vec![object(json!({"probe": true}))])
        .unwrap();
    engine
        .register_flow("blocked".into(), vec![object(json!({"closure": "legacy"}))])
        .unwrap();
    let live = engine
        .execute("run", Object::new(), Object::new())
        .unwrap()
        .last_result;
    let simulated = engine
        .simulate("run", Object::new(), Object::new())
        .unwrap()
        .last_result;
    let blocked = engine
        .simulate("blocked", Object::new(), Object::new())
        .err()
        .unwrap();
    register_core(&mut engine.closures).unwrap();
    let cases: Vec<Object> = serde_json::from_str(include_str!("core-cases.json")).unwrap();
    let mut core = Vec::new();
    for (index, step) in cases.into_iter().enumerate() {
        let name = format!("case-{index}");
        engine.register_flow(name.clone(), vec![step]).unwrap();
        let execution = engine
            .simulate(&name, Object::new(), Object::new())
            .unwrap();
        core.push(execution.last_result);
    }
    let config = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/yaml-runner.yaml");
    let yaml_engine = load_flow_config(&config).unwrap();
    let yaml = yaml_engine
        .simulate("probe", Object::new(), Object::new())
        .unwrap();
    let binary = Command::new(env!("CARGO_BIN_EXE_rule-loom-backend"))
        .args(["simulate", config.to_str().unwrap(), "probe"])
        .output()
        .unwrap();
    assert!(
        binary.status.success(),
        "{}",
        String::from_utf8_lossy(&binary.stderr)
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&binary.stdout).unwrap(),
        expected["yaml"]
    );
    assert_eq!(
        json!({
            "aliases": aliases,
            "conflict": conflict,
            "live": live,
            "simulated": simulated,
            "blocked": blocked,
            "core": core,
            "yaml": {"state": yaml.state, "lastResult": yaml.last_result},
        }),
        expected
    );
}

fn closure(name: &str) -> Closure {
    Closure {
        name: name.into(),
        namespace: None,
        aliases: vec![],
        literal_parameters: vec![],
        implicit_fields: vec![],
        capabilities: None,
        handler: rule_loom_backend::Handler::sync(|_, _, _, _| Ok(Some(json!("live")))),
        simulate: None,
    }
}

fn object(value: Value) -> Object {
    match value {
        Value::Object(object) => object,
        _ => panic!("expected an object"),
    }
}

#[test]
fn bundled_plugin_registration_matches_catalog() {
    let catalog: Value = serde_json::from_str(include_str!("expected/catalog.json")).unwrap();
    let native = rule_loom_backend::NativePlugins::bundled();
    let packages = catalog.as_object().unwrap();
    assert_eq!(packages.len(), 14);
    for (name, contract) in packages {
        let mut registry = rule_loom_backend::Registry::default();
        native.load(name, &mut registry).unwrap();
        let expected = contract["closures"].as_object().unwrap();
        let actual = registry.closure_names();
        assert_eq!(actual.len(), expected.len(), "{name}");
        for (name, capabilities) in expected {
            let closure = registry
                .get(name)
                .unwrap_or_else(|| panic!("Missing {name}"));
            assert_eq!(&json!(closure.capabilities), capabilities, "{name}");
        }
        assert_eq!(json!(registry.input_types()), contract["inputs"], "{name}");
    }
}

#[test]
fn yaml_testing_reports_and_exit_status() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let fixture = root.join("tests/integration/configs/yaml-testing.yaml");
    let original = std::fs::read_to_string(fixture).unwrap().replace(
        "../../../plugins/",
        &format!("{}/", root.join("plugins").display()),
    );
    let directory = tempfile::tempdir().unwrap();
    for (mode, content) in [
        ("pass", original.clone()),
        ("fail", original.replace("count: 7", "count: 99")),
        (
            "exact",
            original.replace("    expect:", "    expect:\n      match: exact"),
        ),
    ] {
        let config = directory.path().join(format!("{mode}.yaml"));
        std::fs::write(&config, content).unwrap();
        let output = Command::new(env!("CARGO_BIN_EXE_rule-loom-backend"))
            .args(["test", config.to_str().unwrap(), "--reporter", "json"])
            .output()
            .unwrap();
        let report: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(
            output.status.code(),
            Some(i32::from(mode != "pass")),
            "{report}"
        );
        assert_eq!(report["passed"], mode == "pass");
        let result = &report["results"][0];
        assert!(result["trace"].as_array().unwrap().iter().any(|event| {
            event["kind"] == "exit" && event["step"] == "count-items" && event["output"] == 7
        }));
        let failures = result["failures"].as_array().unwrap();
        match mode {
            "pass" => assert!(failures.is_empty()),
            "fail" => assert!(failures.iter().any(|failure| failure["path"] == "response")),
            _ => assert!(failures.iter().any(|failure| failure["path"] == "state")),
        }
    }
}
