use std::path::Path;
use std::process::Command;

fn check_fixture(script: &str) {
    let output = Command::new("node")
        .arg(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("tests")
                .join(script),
        )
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

#[test]
fn ai_and_s3_request_contracts() {
    check_fixture("providers-reference.mjs");
}

#[test]
#[ignore = "requires local databases configured with RULELOOM_TEST_POSTGRES or RULELOOM_TEST_MYSQL"]
fn database_query_contracts() {
    assert!(
        std::env::var_os("RULELOOM_TEST_POSTGRES").is_some()
            || std::env::var_os("RULELOOM_TEST_MYSQL").is_some()
    );
    check_fixture("database-reference.mjs");
}

#[test]
fn standalone_and_mounted_input_delivery() {
    check_fixture("inputs-reference.mjs");
}

#[test]
fn google_slack_notion_request_contracts() {
    check_fixture("service-provider-reference.mjs");
}
