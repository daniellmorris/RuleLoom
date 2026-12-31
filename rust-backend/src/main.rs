use rule_loom_backend::{load_flow_config, run_yaml_tests, Object, Orchestrator, Runner};
use serde_json::json;
use std::ffi::OsString;
use std::path::Path;
use std::process::ExitCode;

const USAGE: &str = "Usage: rule-loom-backend <run|simulate> <config.yaml> <flow> [state-json]\n       rule-loom-backend serve <config.yaml>\n       rule-loom-backend orchestrate <config.yaml> [port]\n       rule-loom-backend test <config.yaml> --reporter json";

fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if let [command, path, reporter, json] = args.as_slice() {
        if command == "test" && reporter == "--reporter" && json == "json" {
            return match run_yaml_tests(Path::new(path)) {
                Ok(report) => {
                    println!("{report}");
                    if report["passed"] == true {
                        ExitCode::SUCCESS
                    } else {
                        ExitCode::FAILURE
                    }
                }
                Err(error) => {
                    eprintln!("{error}");
                    ExitCode::FAILURE
                }
            };
        }
    }
    match run(args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

fn run(args: Vec<OsString>) -> Result<(), String> {
    if args.len() == 1 && args[0] == "--help" {
        println!("{USAGE}");
        return Ok(());
    }
    if let [command, path] = args.as_slice() {
        if command == "serve" {
            let runner = Runner::bind(Path::new(path))?;
            for address in runner.addresses()? {
                println!("HTTP input listening on {address}");
            }
            return tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .map_err(|error| error.to_string())?
                .block_on(runner.serve(shutdown_signal()));
        }
    }
    if matches!(
        args.first().and_then(|argument| argument.to_str()),
        Some("orchestrate")
    ) && (2..=3).contains(&args.len())
    {
        let orchestrator = Orchestrator::load(Path::new(&args[1]))?;
        let port = match args.get(2).and_then(|argument| argument.to_str()) {
            Some(port) => port
                .parse::<u16>()
                .map_err(|_| "Invalid orchestrator port.")?,
            None => std::env::var("PORT")
                .ok()
                .and_then(|port| port.parse::<u16>().ok())
                .filter(|port| *port > 0)
                .unwrap_or(4100),
        };
        let host = match std::env::var("RULE_LOOM_BIND_HOST") {
            Ok(host) => host
                .parse::<std::net::IpAddr>()
                .map_err(|_| "RULE_LOOM_BIND_HOST must be an IPv4 or IPv6 address.")?,
            Err(std::env::VarError::NotPresent) => std::net::Ipv4Addr::UNSPECIFIED.into(),
            Err(error) => return Err(format!("Invalid RULE_LOOM_BIND_HOST: {error}")),
        };
        return tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .map_err(|error| error.to_string())?
            .block_on(async {
                let listener = tokio::net::TcpListener::bind((host, port))
                    .await
                    .map_err(|error| error.to_string())?;
                println!(
                    "Orchestrator listening on {}",
                    listener.local_addr().map_err(|error| error.to_string())?
                );
                let result = axum::serve(listener, orchestrator.router())
                    .with_graceful_shutdown(shutdown_signal())
                    .await
                    .map_err(|error| error.to_string());
                orchestrator.shutdown().await;
                result
            });
    }
    let (command, path, flow, state) = match args.as_slice() {
        [command, path, flow] => (command, path, flow, Object::new()),
        [command, path, flow, state] => {
            let state = state.to_str().ok_or("State must be UTF-8 JSON.")?;
            let state =
                serde_json::from_str(state).map_err(|error| format!("Invalid state: {error}"))?;
            (command, path, flow, state)
        }
        _ => return Err(USAGE.into()),
    };
    let simulate = match command.to_str() {
        Some("run") => false,
        Some("simulate") => true,
        _ => return Err(USAGE.into()),
    };
    let flow = flow.to_str().ok_or("Flow name must be UTF-8.")?;
    let engine = load_flow_config(Path::new(path))?;
    let execution = if simulate {
        engine.simulate(flow, state, Object::new())?
    } else {
        engine.execute(flow, state, Object::new())?
    };
    let mut result = json!({"state": execution.state});
    if let Some(value) = execution.last_result {
        result["lastResult"] = value;
    }
    println!("{result}");
    Ok(())
}

async fn shutdown_signal() {
    #[cfg(unix)]
    if let Ok(mut terminate) =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
    {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = terminate.recv() => {}
        }
        return;
    }
    let _ = tokio::signal::ctrl_c().await;
}
