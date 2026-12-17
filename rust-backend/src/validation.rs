use crate::Object;
#[cfg(not(target_arch = "wasm32"))]
use crate::Registry;
use serde_json::Value;
#[cfg(not(target_arch = "wasm32"))]
use std::collections::{HashMap, HashSet};

const RESERVED: &[&str] = &[
    "type",
    "closure",
    "parameters",
    "when",
    "assign",
    "mergeResult",
    "$meta",
    "parameters",
];

pub(crate) fn implicit_parameters(step: &Object) -> Object {
    let mut parameters: Object = step
        .iter()
        .filter(|(key, _)| !RESERVED.contains(&key.as_str()))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    if let Some(explicit) = step.get("parameters").and_then(Value::as_object) {
        parameters.extend(explicit.clone());
    }
    parameters
}

pub(crate) fn normalize_config_steps(steps: Vec<Object>) -> Result<Vec<Object>, String> {
    steps
        .into_iter()
        .map(|mut step| {
            if step.contains_key("cases") {
                if step.contains_key("closure") {
                    return Err("Branch steps cannot specify \"closure\".".into());
                }
                normalize_branch_parameters(&mut step)?;
                step.retain(|key, _| {
                    ["type", "cases", "otherwise", "$meta"].contains(&key.as_str())
                });
            } else {
                let mut parameters = match step.shift_remove("parameters") {
                    Some(Value::Object(parameters)) => parameters,
                    None => Object::new(),
                    Some(_) => return Err("Closure parameters must be an object.".into()),
                };
                let inline: Vec<_> = step
                    .keys()
                    .filter(|key| !RESERVED.contains(&key.as_str()))
                    .cloned()
                    .collect();
                let foreach = step.get("closure").and_then(Value::as_str) == Some("core.for-each");
                for key in inline {
                    let mut value = step.shift_remove(&key).unwrap();
                    if key == "steps" && !foreach {
                        value = normalize_step_list(Some(&value))?;
                    }
                    parameters.insert(key, value);
                }
                match step.get("closure").and_then(Value::as_str) {
                    Some("core.branch") => normalize_branch_parameters(&mut parameters)?,
                    Some("core.for-each") => {
                        if let Some(value @ Value::Array(_)) = parameters.get_mut("steps") {
                            *value = normalize_step_list(Some(value))?;
                        }
                    }
                    _ => {}
                }
                if !parameters.is_empty() {
                    step.insert("parameters".into(), Value::Object(parameters));
                }
            }
            Ok(step)
        })
        .collect()
}

fn normalize_step_list(value: Option<&Value>) -> Result<Value, String> {
    let steps = crate::yaml::parse_steps(value)?;
    Ok(Value::Array(
        normalize_config_steps(steps)?
            .into_iter()
            .map(Value::Object)
            .collect(),
    ))
}

fn normalize_branch_parameters(branch: &mut Object) -> Result<(), String> {
    if let Some(cases) = branch.get_mut("cases").and_then(Value::as_array_mut) {
        for case in cases {
            let case = case
                .as_object_mut()
                .ok_or("Branch cases must be objects.")?;
            for key in ["when", "then"] {
                case.insert(key.into(), normalize_step_list(case.get(key))?);
            }
        }
    }
    if let Some(otherwise) = branch.get_mut("otherwise") {
        *otherwise = normalize_step_list(Some(otherwise))?;
    }
    Ok(())
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn validate_inputs(document: &Value, names: &HashSet<String>) -> Result<(), String> {
    let Some(inputs) = document.get("inputs") else {
        return Ok(());
    };
    let inputs = inputs.as_array().ok_or("inputs must be an array")?;
    let mut by_type: HashMap<&str, Vec<(usize, &Value)>> = HashMap::new();
    for (index, input) in inputs.iter().enumerate() {
        let kind = input
            .get("type")
            .and_then(Value::as_str)
            .ok_or("Input requires a type.")?;
        by_type.entry(kind).or_default().push((index, input));
        let triggers = input
            .get("triggers")
            .and_then(Value::as_array)
            .filter(|triggers| !triggers.is_empty())
            .ok_or_else(|| format!("Input \"{kind}\" must provide at least one trigger."))?;
        for (trigger_index, trigger) in triggers.iter().enumerate() {
            let path = format!("inputs[{index}].triggers[{trigger_index}]");
            let flow = trigger
                .get("flow")
                .and_then(Value::as_str)
                .filter(|flow| !flow.is_empty())
                .ok_or_else(|| format!("Trigger at {path} is missing required \"flow\"."))?;
            if !names.contains(flow) {
                return Err(format!(
                    "Trigger flow \"{flow}\" does not match any configured flow."
                ));
            }
        }
    }
    for (kind, inputs) in by_type {
        if inputs.len() < 2 {
            continue;
        }
        let mut seen = HashSet::new();
        for (_, input) in inputs {
            let id = input.get("id").and_then(Value::as_str).filter(|id| !id.is_empty())
                .ok_or_else(|| format!("Input type \"{kind}\" has multiple instances; each instance must provide a unique \"id\"."))?;
            if !seen.insert(id) {
                return Err(format!(
                    "Input type \"{kind}\" has duplicate instance id \"{id}\"."
                ));
            }
        }
    }
    Ok(())
}

#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, serde::Serialize)]
pub(crate) struct FlowIssue {
    level: &'static str,
    pub(crate) message: String,
    flow: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    closure: Option<String>,
    path: String,
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn validate_flow(registry: &Registry, flow: &str, steps: &[Object]) -> Vec<FlowIssue> {
    let mut issues = Vec::new();
    validate_steps(
        registry,
        flow,
        &format!("flows[{flow}].steps"),
        steps,
        &mut issues,
    );
    issues
}

#[cfg(not(target_arch = "wasm32"))]
fn validate_steps(
    registry: &Registry,
    flow: &str,
    prefix: &str,
    steps: &[Object],
    issues: &mut Vec<FlowIssue>,
) {
    for (index, step) in steps.iter().enumerate() {
        let path = format!("{prefix}[{index}]");
        let implicit = registry.implicit(step);
        let name = implicit.map(|closure| closure.name.clone()).or_else(|| {
            step.get("closure")
                .and_then(Value::as_str)
                .filter(|name| !name.is_empty())
                .map(str::to_owned)
        });
        let implicit_params = implicit.map(|_| Value::Object(implicit_parameters(step)));
        let parameters = implicit_params.as_ref().or_else(|| step.get("parameters"));
        let step_issues = match name.as_deref() {
            None => vec![
                "Step is missing \"closure\" and does not satisfy any implicit closure matcher."
                    .into(),
            ],
            Some(name) if registry.get(name).is_none() => {
                vec![format!("Closure \"{name}\" is not registered.")]
            }
            Some(name) => validate_params(registry, name, parameters),
        };
        issues.extend(step_issues.into_iter().map(|message| FlowIssue {
            level: "error",
            message,
            flow: flow.into(),
            closure: name.clone(),
            path: path.clone(),
        }));
        if name
            .as_deref()
            .and_then(|name| registry.get(name))
            .is_some_and(|closure| closure.name == "core.branch")
        {
            if let Some(cases) = parameters
                .and_then(|parameters| parameters.get("cases"))
                .and_then(Value::as_array)
            {
                for (case_index, case) in cases.iter().enumerate() {
                    for field in ["when", "then"] {
                        validate_branch_steps(
                            registry,
                            flow,
                            format!("{path}.cases[{case_index}].{field}"),
                            case.get(field),
                            issues,
                        );
                    }
                }
            }
            if let Some(otherwise) = parameters.and_then(|parameters| parameters.get("otherwise")) {
                validate_branch_steps(
                    registry,
                    flow,
                    format!("{path}.otherwise"),
                    Some(otherwise),
                    issues,
                );
            }
        }
        if let Some(when) = step.get("when") {
            let conditions = when
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or(std::slice::from_ref(when));
            for (index, condition) in conditions.iter().enumerate() {
                let name = condition.get("closure").and_then(Value::as_str);
                let condition_issues = match name {
                    None => vec!["Condition closure is required.".into()],
                    Some(name) if registry.get(name).is_none() => {
                        vec![format!("Condition closure \"{name}\" is not registered.")]
                    }
                    Some(name) => validate_params(registry, name, condition.get("parameters")),
                };
                let path = if when.is_array() {
                    format!("{path}.when[{index}]")
                } else {
                    format!("{path}.when")
                };
                issues.extend(condition_issues.into_iter().map(|message| FlowIssue {
                    level: "error",
                    message,
                    flow: flow.into(),
                    closure: name.map(str::to_owned),
                    path: path.clone(),
                }));
            }
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn validate_branch_steps(
    registry: &Registry,
    flow: &str,
    path: String,
    value: Option<&Value>,
    issues: &mut Vec<FlowIssue>,
) {
    match crate::yaml::parse_steps(value) {
        Ok(steps) => validate_steps(registry, flow, &path, &steps, issues),
        Err(message) => issues.push(FlowIssue {
            level: "error",
            message,
            flow: flow.into(),
            closure: Some("core.branch".into()),
            path,
        }),
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn validate_params(registry: &Registry, closure: &str, parameters: Option<&Value>) -> Vec<String> {
    let Some(signature) = registry.signature(closure) else {
        return Vec::new();
    };
    let mut issues = Vec::new();
    let descriptors = signature
        .get("parameters")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    for descriptor in descriptors {
        let Some(name) = descriptor.get("name").and_then(Value::as_str) else {
            continue;
        };
        let value = parameters.and_then(|parameters| parameters.get(name));
        if descriptor.get("required") == Some(&Value::Bool(true))
            && value.is_none_or(Value::is_null)
        {
            issues.push(format!(
                "Closure \"{closure}\" is missing required parameter \"{name}\"."
            ));
            continue;
        }
        if descriptor.get("type").and_then(Value::as_str) == Some("flowSteps")
            && value.is_some_and(|value| !value.is_array())
        {
            issues.push(format!(
                "Parameter \"{name}\" on closure \"{closure}\" must be an array of steps."
            ));
        }
    }
    if signature.get("allowAdditionalParameters") != Some(&Value::Bool(true)) {
        if let Some(parameters) = parameters.and_then(Value::as_object) {
            for key in parameters.keys().filter(|key| !key.starts_with('$')) {
                if !descriptors
                    .iter()
                    .any(|descriptor| descriptor.get("name").and_then(Value::as_str) == Some(key))
                {
                    issues.push(format!(
                        "Parameter \"{key}\" is not defined for closure \"{closure}\"."
                    ));
                }
            }
        }
    }
    issues
}
