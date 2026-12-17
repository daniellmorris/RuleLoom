use std::process::Command;

#[test]
fn github_plugin_refresh_and_integrity() {
    let output = Command::new("node")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/github-reference.mjs"
        ))
        .arg(env!("CARGO_BIN_EXE_rule-loom-backend"))
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}
