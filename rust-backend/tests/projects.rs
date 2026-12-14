use rule_loom_backend::Runner;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/integration/configs/multi-yaml")
}

#[tokio::test(flavor = "multi_thread")]
async fn project_routes_share_a_listener_and_keep_separate_listeners_isolated() {
    let runner = Runner::bind(&fixture().join("runner.yaml")).unwrap();
    let addresses = runner.addresses().unwrap();
    assert_eq!(addresses.len(), 2);
    assert_ne!(addresses[0], addresses[1]);
    let (stop, shutdown) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(runner.serve(async {
        let _ = shutdown.await;
    }));
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap();
    let [public, private] = addresses.as_slice() else {
        unreachable!()
    };
    for (method, address, path, expected) in [
        (
            reqwest::Method::POST,
            public,
            "/api/devices/kitchen",
            "lights",
        ),
        (
            reqwest::Method::GET,
            public,
            "/api/devices/kitchen",
            "alerts",
        ),
        (reqwest::Method::POST, private, "/devices/kitchen", "alerts"),
    ] {
        let response = client
            .request(method, format!("http://{address}{path}"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.text().await.unwrap().trim_matches('"'), expected);
    }
    let missing = client
        .get(format!("http://{private}/api/devices/kitchen"))
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), 404);
    stop.send(()).unwrap();
    task.await.unwrap().unwrap();
}

#[test]
fn duplicate_project_routes_report_both_files() {
    let folder = tempfile::tempdir().unwrap();
    fs::create_dir(folder.path().join("flows")).unwrap();
    let mut root = fs::read_to_string(fixture().join("runner.yaml")).unwrap();
    let plugins = Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins");
    root = root.replace(
        "{ source: npm, name: rule-loom-core }",
        &format!(
            "{{ source: file, path: {:?} }}",
            plugins.join("rule-loom-core")
        ),
    );
    root = root.replace(
        "{ source: npm, name: rule-loom-plugin-http }",
        &format!(
            "{{ source: file, path: {:?} }}",
            plugins.join("rule-loom-plugin-http")
        ),
    );
    let root_path = folder.path().join("runner.yaml");
    fs::write(&root_path, root).unwrap();
    fs::copy(
        fixture().join("flows/lights.yaml"),
        folder.path().join("flows/lights.yaml"),
    )
    .unwrap();
    let alerts = fs::read_to_string(fixture().join("flows/alerts.yaml")).unwrap();
    fs::write(
        folder.path().join("flows/alerts.yaml"),
        alerts.replace("GET, path: /devices/:id", "post, path: /DEVICES/:name/"),
    )
    .unwrap();
    let error = Runner::bind(&root_path).err().unwrap();
    assert!(error.contains("Duplicate HTTP route POST"), "{error}");
    assert!(
        error.contains("flows/lights.yaml") && error.contains("flows/alerts.yaml"),
        "{error}"
    );
}

#[test]
fn rejects_missing_project_files_and_paths_outside_the_folder() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("runner.yaml");
    fs::write(&path, "files: [missing.yaml]").unwrap();
    assert!(Runner::bind(&path).err().unwrap().contains("missing.yaml"));
    fs::write(&path, "files: [../outside.yaml]").unwrap();
    assert!(Runner::bind(&path)
        .err()
        .unwrap()
        .contains("Invalid project YAML path"));
}
