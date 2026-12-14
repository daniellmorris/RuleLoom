use std::process::Command;

#[test]
fn notifications_reach_loopback() {
    let output = Command::new("node")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/notifications-reference.mjs"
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
