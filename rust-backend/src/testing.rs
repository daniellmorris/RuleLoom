use crate::config::load_config;
use crate::core::equal;
use crate::values::{assert_safe, safe_path, set_path};
use crate::{Engine, NativePlugins, Object};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};

pub fn run_yaml_tests(path: &Path) -> Result<Value, String> {
    let path = std::path::absolute(path).map_err(|error| error.to_string())?;
    // The test declarations are read independently of configuration secret expansion.
    let cases = crate::yaml::read_yaml(&path, "YAML tests")?;
    let tests = cases
        .get("tests")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut results = Vec::with_capacity(tests.len());
    for test in tests {
        let (mut engine, _) = load_config(&path, &NativePlugins::bundled())?;
        let name = test
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
            .ok_or("YAML test requires a name.")?;
        let flow = test
            .get("flow")
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
            .ok_or("YAML test requires a flow.")?;
        let mocks = test
            .get("mocks")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default();
        install(&mut engine, mocks)?;
        let state = test
            .get("state")
            .or_else(|| test.get("seed"))
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let runtime = Object::from_iter([
            ("recordLevel".into(), json!("full")),
            ("testing".into(), json!(true)),
            ("simulate".into(), json!(true)),
        ]);
        let (execution, trace) = engine.execute_recorded(flow, state, runtime, usize::MAX);
        let mut report = json!({"name": name, "flow": flow, "trace": trace});
        let failures = match execution {
            Ok(execution) => {
                let failures = failures(test.get("expect"), &execution.state, &trace);
                report["state"] = json!(execution.state);
                if let Some(value) = execution.last_result {
                    report["output"] = value;
                }
                failures
            }
            Err(error) => {
                report["error"] = json!(error);
                vec![json!({"message": error, "trace": trace})]
            }
        };
        report["passed"] = json!(failures.is_empty());
        report["failures"] = json!(failures);
        results.push(report);
    }
    Ok(
        json!({"configPath": path, "passed": results.iter().all(|result| result["passed"] == true), "results": results}),
    )
}

fn install(engine: &mut Engine, mocks: &[Value]) -> Result<(), String> {
    let mut grouped: HashMap<String, Vec<Value>> = HashMap::new();
    for mock in mocks {
        let name = mock
            .get("name")
            .and_then(Value::as_str)
            .ok_or("Mock requires a closure name.")?;
        grouped.entry(name.into()).or_default().push(mock.clone());
    }
    for (name, mocks) in grouped {
        let definition = engine
            .closures
            .get_mut(&name)
            .ok_or_else(|| format!("Mock references unknown closure \"{name}\"."))?;
        let original = definition.clone();
        let counts = Mutex::new((0_u64, vec![0_usize; mocks.len()]));
        let setup = Arc::new((name, mocks, original, counts));
        let mock_handler = crate::Handler::asynchronous(move |frame, state, params, runtime| {
            let setup = setup.clone();
            Box::pin(async move {
                let (name, mocks, original, counts) = setup.as_ref();
                let active = frame.engine().active_step(name);
                let selection = {
                    let mut counts = counts.lock().expect("YAML mock counter lock");
                    counts.0 += 1;
                    let call_index = counts.0;
                    mocks
                        .iter()
                        .enumerate()
                        .find(|(_, mock)| {
                            mock.get("callIndex")
                                .and_then(Value::as_u64)
                                .is_none_or(|index| index == call_index)
                                && mock.get("id").is_none_or(|id| Some(id) == active.as_ref())
                                && mock.get("when").is_none_or(|expected| {
                                    matches(
                                        Some(&json!(params.cloned().unwrap_or_default())),
                                        expected,
                                        false,
                                    )
                                })
                        })
                        .map(|(index, mock)| {
                            let invocation = counts.1[index];
                            counts.1[index] += 1;
                            (mock, invocation)
                        })
                };
                let Some((mock, invocation)) = selection else {
                    return original.invoke(frame, state, params, runtime).await;
                };
                let passthrough = mock.get("passthrough") == Some(&Value::Bool(true));
                if passthrough
                    && original
                        .capabilities
                        .as_ref()
                        .is_none_or(|caps| caps.iter().any(|cap| cap != "pure"))
                {
                    return Err(format!("Mock passthrough is not allowed for side-effect closure \"{name}\" during simulation."));
                }
                patch(state, mock.get("set"))?;
                if let Some(error) = mock
                    .get("error")
                    .and_then(Value::as_str)
                    .filter(|error| !error.is_empty())
                {
                    return Err(error.into());
                }
                let value = if passthrough {
                    original.invoke(frame, state, params, runtime).await?
                } else if let Some(sequence) = mock.get("sequence").and_then(Value::as_array) {
                    sequence
                        .get(invocation)
                        .or_else(|| sequence.last())
                        .cloned()
                } else {
                    mock.get("output").cloned()
                };
                patch(state, mock.get("patchAfter"))?;
                Ok(value)
            })
        });
        definition.handler = mock_handler.clone();
        definition.simulate = Some(mock_handler);
    }
    Ok(())
}

fn patch(state: &mut Object, patch: Option<&Value>) -> Result<(), String> {
    if let Some(value) = patch {
        assert_safe(value, "YAML test state patch", 0)?;
        if let Some(values) = value.as_object() {
            for (path, value) in values {
                safe_path(path, "YAML test state patch path")?;
                set_path(state, path, Some(value.clone()))?;
            }
        }
    }
    Ok(())
}

fn failures(expectation: Option<&Value>, state: &Object, trace: &[Value]) -> Vec<Value> {
    let mut failures = Vec::new();
    let Some(expectation) = expectation else {
        return failures;
    };
    let exact = expectation.get("match").and_then(Value::as_str) == Some("exact");
    for (key, actual) in [
        ("response", state.get("response")),
        ("state", Some(&json!(state))),
    ] {
        compare(
            &mut failures,
            key,
            expectation.get(key),
            actual,
            trace,
            exact,
        );
    }
    if let Some(nodes) = expectation.get("nodes").and_then(Value::as_array) {
        for node in nodes {
            let Some(id) = node.get("id").and_then(Value::as_str) else {
                continue;
            };
            let mut events = trace.iter().filter(|event| {
                event.get("kind").and_then(Value::as_str) == Some("exit")
                    && event.get("step").and_then(Value::as_str) == Some(id)
            });
            let event = match node.get("callIndex").and_then(Value::as_u64) {
                Some(index) if index > 0 => events.nth((index - 1) as usize),
                _ => events.next_back(),
            };
            let Some(event) = event else {
                failures.push(json!({"message": format!("No exit event recorded for node \"{id}\"."), "path": format!("nodes.{id}"), "trace": trace}));
                continue;
            };
            for (expected, actual) in [("output", "output"), ("state", "stateAfter")] {
                compare(
                    &mut failures,
                    &format!("nodes.{id}.{expected}"),
                    node.get(expected),
                    event.get(actual),
                    trace,
                    exact,
                );
            }
        }
    }
    failures
}

fn compare(
    failures: &mut Vec<Value>,
    path: &str,
    expected: Option<&Value>,
    actual: Option<&Value>,
    trace: &[Value],
    exact: bool,
) {
    if let Some(expected) = expected.filter(|expected| !matches(actual, expected, exact)) {
        let mut failure = json!({"message": format!("Expectation failed at {path}."), "path": path, "expected": expected, "trace": trace});
        if let Some(actual) = actual {
            failure["actual"] = actual.clone();
        }
        failures.push(failure);
    }
}

fn matches(actual: Option<&Value>, expected: &Value, exact: bool) -> bool {
    match (actual, expected.as_object()) {
        (Some(Value::Object(actual)), Some(expected)) if !exact => expected
            .iter()
            .all(|(key, value)| matches(actual.get(key), value, exact)),
        (Some(actual), _) => equal(actual, expected),
        _ => false,
    }
}
