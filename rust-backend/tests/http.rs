use rule_loom_backend::{Engine, NativePlugins, Object};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::Command;
use std::thread;
use std::time::{Duration, Instant};

#[test]
fn outbound_request_contract() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(10);
        {
            let stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        assert!(Instant::now() < deadline, "HTTP request did not arrive");
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => panic!("{error}"),
                }
            };
            reply(stream);
        }
    });

    let cases = [
        json!({"baseUrl": base_url, "url": "/check", "method": "post", "body": {"value": 7}}),
        json!({"baseUrl": base_url, "url": "/check", "method": "TRACE"}),
        json!({"baseUrl": base_url, "url": "/check", "method": "track"}),
        json!({"baseUrl": base_url, "url": "/check", "method": "CONNECT"}),
        json!({"baseUrl": base_url, "url": "/check", "method": "BAD METHOD"}),
        json!({"baseUrl": base_url, "url": "/check", "method": "HEAD", "body": "invalid"}),
    ];
    let expected = json!([
        {"result":{"status":201,"headers":{"content-type":"application/json","content-length":"11","connection":"close"},"body":{"ok":true}}},
        {"error":"'TRACE' HTTP method is unsupported."},
        {"error":"'TRACK' HTTP method is unsupported."},
        {"error":"'CONNECT' HTTP method is unsupported."},
        {"error":"'BAD METHOD' is not a valid HTTP method."},
        {"error":"Request with GET/HEAD method cannot have body."}
    ]);
    let mut engine = Engine::default();
    NativePlugins::bundled()
        .load("rule-loom-plugin-http", &mut engine.closures)
        .unwrap();
    let actual: Vec<_> = cases
        .into_iter()
        .enumerate()
        .map(|(index, parameters)| {
            let name = index.to_string();
            let step = json!({"closure": "http.request", "parameters": parameters});
            engine
                .register_flow(name.clone(), vec![step.as_object().unwrap().clone()])
                .unwrap();
            match engine.execute(&name, Object::new(), Object::new()) {
                Ok(execution) => json!({"result": execution.last_result}),
                Err(error) => json!({"error": error}),
            }
        })
        .collect();
    server.join().unwrap();
    assert_eq!(json!(actual), expected);
}

fn reply(mut stream: TcpStream) {
    stream.set_nonblocking(false).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut reader = BufReader::new(&mut stream);
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    assert_eq!(line.trim_end(), "POST /check HTTP/1.1");

    let mut length = 0;
    let mut content_type = None;
    loop {
        line.clear();
        assert_ne!(reader.read_line(&mut line).unwrap(), 0);
        if line == "\r\n" {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                length = value.trim().parse().unwrap();
            } else if name.eq_ignore_ascii_case("content-type") {
                content_type = Some(value.trim().to_owned());
            }
        }
    }
    assert_eq!(content_type.as_deref(), Some("application/json"));
    assert_eq!(length, 11);
    let mut body = vec![0; length];
    reader.read_exact(&mut body).unwrap();
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body, json!({"value": 7}));
    stream.write_all(b"HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}").unwrap();
}

#[test]
fn runner_http_contract() {
    check_fixture("runner-reference.mjs");
}

#[test]
fn orchestrator_contract_and_store_round_trips() {
    check_fixture("orchestrator-reference.mjs");
}

fn check_fixture(script: &str) {
    let output = Command::new("node")
        .arg(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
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
fn nested_http_requests_run_with_the_blocking_pool_occupied() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(1)
        .enable_all()
        .build()
        .unwrap();

    runtime.block_on(async {
        use axum::{routing::get, Json, Router};
        use tokio::sync::oneshot;

        let (started, started_rx) = oneshot::channel();
        let (release_worker, release_rx) = std::sync::mpsc::channel();
        let blocking_job = tokio::task::spawn_blocking(move || {
            started.send(()).unwrap();
            let _ = release_rx.recv_timeout(Duration::from_secs(10));
        });
        started_rx.await.unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let upstream = tokio::spawn(async move {
            let app = Router::new()
                .route("/score", get(|| async { Json(json!({"score": 87})) }))
                .route(
                    "/slow",
                    get(|| async {
                        tokio::time::sleep(Duration::from_secs(2)).await;
                        Json(json!({"score": 87}))
                    }),
                );
            axum::serve(listener, app).await.unwrap();
        });

        let yaml = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(
            yaml.path(),
            r#"
closures:
  - name: lookup
    type: flow
    steps:
      - closure: core.branch
        parameters:
          otherwise:
            - closure: core.assign
              parameters:
                target: score
                value:
                  $call:
                    name: http.request
                    parameters:
                      url: ${state.url}
                      timeoutMs: ${state.timeout}
"#,
        )
        .unwrap();
        let mut engine = Engine::default();
        rule_loom_backend::register_core(&mut engine.closures).unwrap();
        NativePlugins::bundled()
            .load("rule-loom-plugin-http", &mut engine.closures)
            .unwrap();
        rule_loom_backend::load_yaml_plugin(&mut engine.closures, yaml.path()).unwrap();
        engine
            .register_flow(
                "run".into(),
                vec![Object::from_iter([("closure".into(), json!("lookup"))])],
            )
            .unwrap();

        let run = |path: &str, timeout| {
            let state = Object::from_iter([
                ("url".into(), json!(format!("{base}/{path}"))),
                ("timeout".into(), json!(timeout)),
            ]);
            engine.execute_recorded_async("run", state, Object::new(), 100)
        };
        let (result, trace) = tokio::time::timeout(Duration::from_secs(3), run("score", 1000))
            .await
            .expect("HTTP uses the async runtime even inside nested steps");
        assert_eq!(result.unwrap().state["score"]["body"]["score"], 87);
        assert!(trace
            .iter()
            .any(|event| event["closure"] == "lookup" && event["kind"] == "exit"));

        let (timed_out, _) = tokio::time::timeout(Duration::from_secs(3), run("slow", 50))
            .await
            .unwrap();
        assert_eq!(
            timed_out.err().unwrap(),
            format!("Request to {base}/slow timed out after 50ms")
        );

        release_worker.send(()).unwrap();
        blocking_job.await.unwrap();
        upstream.abort();
    });
}
