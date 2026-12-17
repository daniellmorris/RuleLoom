use crate::values::assert_safe;
use crate::yaml::{parse_document, parse_steps, register_yaml_closures};
use crate::{register_core, Closure, Engine, Object};
use serde_json::{json, Value};
use wasm_bindgen::prelude::*;
use web_time::Instant;

#[wasm_bindgen]
pub fn simulate(config: &str, flow: &str, state: &str) -> String {
    let start = Instant::now();
    let mut report = match prepare(config, state) {
        Ok((engine, state, warnings)) => {
            let (result, trace) = engine.execute_recorded(
                flow,
                state,
                Object::from_iter([
                    ("simulate".into(), json!(true)),
                    ("recordLevel".into(), json!("references")),
                ]),
                250,
            );
            match result {
                Ok(result) => json!({
                    "result": { "state": result.state, "lastResult": result.last_result },
                    "trace": trace,
                    "warnings": warnings,
                }),
                Err(error) => json!({ "error": error, "trace": trace, "warnings": warnings }),
            }
        }
        Err(error) => json!({ "error": error, "trace": [], "warnings": [] }),
    };
    report["durationMs"] = json!(start.elapsed().as_millis() as u64);
    report.to_string()
}

pub(crate) fn state_references(state: &Object) -> Vec<Value> {
    struct References(Vec<Value>);

    impl References {
        fn add(&mut self, path: String, value: &Value, depth: usize) -> bool {
            if self.0.len() >= 150 {
                return false;
            }
            if path.len() > 256 {
                return true;
            }
            let kind = match value {
                Value::Null => "null",
                Value::Bool(_) => "boolean",
                Value::Number(_) => "number",
                Value::String(_) => "string",
                Value::Object(_) => "object",
                Value::Array(_) => "array",
            };
            self.0.push(json!({ "path": path, "type": kind }));
            if depth < 12 {
                match value {
                    Value::Object(object) => self.object(&path, object, depth + 1),
                    Value::Array(array) => {
                        for (index, value) in array.iter().enumerate() {
                            if !self.add(format!("{path}[{index}]"), value, depth + 1) {
                                break;
                            }
                        }
                    }
                    _ => {}
                }
            }
            true
        }

        fn object(&mut self, parent: &str, object: &Object, depth: usize) {
            for (key, value) in object {
                if key.is_empty()
                    || key.len() > 256
                    || key.contains('}')
                    || key.chars().any(char::is_control)
                {
                    continue;
                }
                let path = if key
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_$-".contains(&b))
                {
                    format!("{parent}.{key}")
                } else {
                    let prefix = if parent == "state" { "state." } else { parent };
                    format!("{prefix}[{}]", json!(key))
                };
                if crate::values::safe_path(&path, "State reference").is_err() {
                    continue;
                }
                if !self.add(path, value, depth) {
                    break;
                }
            }
        }
    }

    let mut references = References(Vec::new());
    references.object("state", state, 1);
    references.0
}

fn prepare(config: &str, state: &str) -> Result<(Engine, Object, Vec<&'static str>), String> {
    let document = parse_document(config, "Browser configuration")?;
    if state.len() > 2 * 1024 * 1024 {
        return Err("Initial state exceeds the maximum size (2097152 bytes).".into());
    }
    let state: Object = serde_json::from_str(state).map_err(|error| error.to_string())?;
    assert_safe(&Value::Object(state.clone()), "Initial state", 0)?;

    let mut engine = Engine::default();
    register_core(&mut engine.closures)?;
    for name in ["core.runner-call", "http.request"] {
        engine.closures.register(Closure {
            name: name.into(),
            namespace: None,
            aliases: vec![],
            implicit_fields: vec![],
            literal_parameters: vec![],
            capabilities: Some(vec!["network".into()]),
            handler: crate::Handler::sync(|_, _, _, _| {
                Err("Network calls are unavailable in browser simulation.".into())
            }),
            simulate: None,
        })?;
    }

    if let Some(closures) = document.get("closures") {
        register_yaml_closures(&mut engine.closures, closures)?;
    }
    for definition in document
        .get("flows")
        .and_then(Value::as_array)
        .ok_or("A browser config requires flows.")?
    {
        let name = definition
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
            .ok_or("Flow definitions require a name.")?;
        let steps =
            crate::validation::normalize_config_steps(parse_steps(definition.get("steps"))?)?;
        engine.register_flow(name.into(), steps)?;
    }

    let mut warnings = Vec::new();
    if document
        .get("inputs")
        .and_then(Value::as_array)
        .is_some_and(|inputs| !inputs.is_empty())
    {
        warnings.push(
            "Configured inputs do not start in the browser. Use initial state to supply mock data.",
        );
    }
    if document
        .get("plugins")
        .and_then(Value::as_array)
        .is_some_and(|plugins| !plugins.is_empty())
    {
        warnings.push("The browser uses bundled Core and inline YAML closures. External plugin entries are skipped.");
    }
    if document.get("secrets").is_some() {
        warnings.push("Configured secrets are unavailable in browser simulation.");
    }
    Ok((engine, state, warnings))
}
