use crate::values::{assert_safe, get_path, merge, resolve, safe_path, set_path, truthy};
use crate::{Closure, Handler, Object, Registry};
use serde_json::Value;
use std::io::Read;
use std::path::Path;
use std::sync::Arc;

const MAX_BYTES: usize = 2 * 1024 * 1024;

pub fn load_yaml_plugin(registry: &mut Registry, path: &Path) -> Result<(), String> {
    let label = format!("Config plugin {}", path.display());
    let document = read_yaml(path, &label)?;
    let entries = if document.is_array() {
        &document
    } else {
        document.get("closures").unwrap_or(&Value::Null)
    };
    register_yaml_closures(registry, entries)
}

pub(crate) fn read_yaml(path: &Path, label: &str) -> Result<Value, String> {
    let file = std::fs::File::open(path).map_err(|error| format!("{label}: {error}"))?;
    let mut bytes = Vec::new();
    file.take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("{label}: {error}"))?;
    let text = std::str::from_utf8(&bytes).map_err(|error| format!("{label}: {error}"))?;
    parse_document(text, label)
}

pub(crate) fn parse_document(text: &str, label: &str) -> Result<Value, String> {
    if text.len() > MAX_BYTES {
        return Err(format!(
            "{label} exceeds the maximum size ({MAX_BYTES} bytes)."
        ));
    }
    let document = serde_saphyr::from_str(text).map_err(|error| format!("{label}: {error}"))?;
    assert_safe(&document, label, 0)?;
    let mut pending = vec![&document];
    let mut count = 0;
    while let Some(value) = pending.pop() {
        count += 1;
        if count > 100_000 {
            return Err(format!("{label} exceeds the maximum node count (100000)."));
        }
        match value {
            Value::Array(array) => pending.extend(array),
            Value::Object(object) => pending.extend(object.values()),
            _ => {}
        }
    }
    Ok(document)
}

pub(crate) fn register_yaml_closures(
    registry: &mut Registry,
    entries: &Value,
) -> Result<(), String> {
    if entries.is_null() {
        return Ok(());
    }
    let mut updated = registry.clone();
    for entry in entries
        .as_array()
        .ok_or("Expected an array of closure definitions.")?
    {
        let name = entry
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
            .ok_or("Closure definitions require a name.")?
            .to_owned();
        let handler: Handler = match entry.get("type").and_then(Value::as_str) {
            Some("template") => match entry.get("template").and_then(Value::as_str) {
                Some("set-state") => set_state_handler(entry, &name)?,
                Some("respond") => respond_handler(entry),
                _ => return Err(format!("Unknown template for closure \"{name}\".")),
            },
            Some("flow") => {
                let steps =
                    crate::validation::normalize_config_steps(parse_steps(entry.get("steps"))?)?;
                if steps.is_empty() {
                    return Err(format!("Flow closure \"{name}\" requires steps."));
                }
                let steps: Arc<[Object]> = steps.into();
                Handler::asynchronous(move |frame, state, parameters, runtime| {
                    let steps = steps.clone();
                    Box::pin(
                        async move { frame.run_steps(&steps, state, runtime, parameters).await },
                    )
                })
            }
            Some("module") => {
                return Err(format!(
                    "Closure \"{name}\" requires a native Rust module port."
                ))
            }
            _ => return Err(format!("Unknown closure type for \"{name}\".")),
        };
        updated.register(Closure {
            name: name.clone(),
            namespace: None,
            aliases: Vec::new(),
            literal_parameters: Vec::new(),
            implicit_fields: Vec::new(),
            capabilities: Some(vec!["pure".into()]),
            handler,
            simulate: None,
        })?;
        let signature = match entry.get("template").and_then(Value::as_str) {
            Some("set-state") => serde_json::json!({"parameters":[{"name":"value"}]}),
            Some("respond") => {
                serde_json::json!({"parameters":[{"name":"body"},{"name":"headers"},{"name":"status"}]})
            }
            _ => serde_json::json!({"allowAdditionalParameters":true}),
        };
        updated.set_signature(&name, signature)?;
    }
    *registry = updated;
    Ok(())
}

pub(crate) fn parse_steps(steps: Option<&Value>) -> Result<Vec<Object>, String> {
    steps
        .and_then(Value::as_array)
        .ok_or("Expected an array of steps.")?
        .iter()
        .map(|step| {
            step.as_object()
                .cloned()
                .ok_or_else(|| "Invalid flow step.".into())
        })
        .collect()
}

fn set_state_handler(entry: &Value, name: &str) -> Result<Handler, String> {
    let target = entry
        .get("target")
        .and_then(Value::as_str)
        .filter(|target| !target.is_empty())
        .ok_or("set-state requires a target.")?
        .to_owned();
    let template = entry.get("value").cloned();
    let merge_value = truthy(entry.get("merge"));
    let label = format!("Template closure \"{name}\"");
    Ok(Handler::sync(move |_, state, parameters, runtime| {
        let empty = Object::new();
        let parameters = parameters.unwrap_or(&empty);
        safe_path(&target, &format!("{label} target"))?;
        let mut value = match template.as_ref().or_else(|| parameters.get("value")) {
            Some(value) => resolve(value, state, runtime, parameters)?,
            None => None,
        };
        if let Some(value) = &value {
            assert_safe(value, &format!("{label} value"), 0)?;
        }
        if merge_value {
            if let (Some(Value::Object(current)), Some(Value::Object(new))) =
                (get_path(state, &target), &value)
            {
                let mut merged = Value::Object(current.clone());
                merge(&mut merged, Value::Object(new.clone()));
                value = Some(merged);
            }
        }
        set_path(state, &target, value)?;
        Ok(get_path(state, &target).cloned())
    }))
}

fn respond_handler(entry: &Value) -> Handler {
    let defaults = entry.as_object().cloned().unwrap_or_default();
    Handler::sync(move |_, state, parameters, runtime| {
        let empty = Object::new();
        let parameters = parameters.unwrap_or(&empty);
        let mut response = Object::new();
        for key in ["status", "body", "headers"] {
            let source = parameters
                .get(key)
                .filter(|value| !value.is_null())
                .or_else(|| defaults.get(key));
            let value = match source {
                Some(source) if key != "headers" || truthy(Some(source)) => {
                    resolve(source, state, runtime, parameters)?
                }
                _ => None,
            };
            if key == "status" {
                let status = value
                    .as_ref()
                    .filter(|value| !value.is_null())
                    .map_or(200.0, |value| crate::values::number(Some(value)));
                response.insert(key.into(), crate::values::json_number(status));
            } else if let Some(value) = value {
                response.insert(key.into(), value);
            }
        }
        let response = Value::Object(response);
        state.insert("response".into(), response.clone());
        Ok(Some(response))
    })
}
