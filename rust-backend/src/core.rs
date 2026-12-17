mod date;
#[cfg(not(target_arch = "wasm32"))]
mod runner_call;
mod text;
mod utilities;

use crate::values::{assert_safe, get_path, merge, number, safe_path, set_path, truthy};
use crate::yaml::parse_steps;
use crate::{Closure, Engine, Handler, Object, Registry};
use serde_json::Value;

type CoreHandler = fn(&Engine, &mut Object, &Object, &Object) -> Result<Option<Value>, String>;

/// Register the implemented native core closures.
pub fn register_core(registry: &mut Registry) -> Result<(), String> {
    let definitions: &[(&str, &[&str], &[&str], CoreHandler)] = &[
        ("assign", &[], &[], assign),
        ("log", &[], &[], |_, state, params, runtime| {
            let message = params
                .get("message")
                .filter(|value| !value.is_null())
                .cloned()
                .unwrap_or_else(|| Value::String("RuleLoom log".into()));
            eprintln!(
                "{} {}",
                crate::values::js_string(&message),
                serde_json::json!({"state": state, "runtime": runtime})
            );
            Ok(Some(message))
        }),
        ("respond", &[], &[], respond),
        ("truthy", &[], &[], |_, _, params, _| {
            boolean(truthy(params.get("value")))
        }),
        ("equals", &[], &[], |_, _, params, _| {
            boolean(match (params.get("left"), params.get("right")) {
                (Some(left), Some(right)) => equal(left, right),
                (left, right) => left == right,
            })
        }),
        ("greater-than", &[], &[], |_, _, params, _| {
            boolean(number(params.get("left")) > number(params.get("right")))
        }),
        ("less-than", &[], &[], |_, _, params, _| {
            boolean(number(params.get("left")) < number(params.get("right")))
        }),
        ("includes", &[], &[], includes),
        ("length", &[], &[], length),
    ];
    let mut updated = registry.clone();
    let utilities = utilities::HANDLERS
        .iter()
        .chain(date::HANDLERS)
        .chain(text::HANDLERS)
        .map(|&(name, handler)| (name, &[][..], &[][..], handler));
    let synchronous =
        definitions
            .iter()
            .copied()
            .chain(utilities)
            .map(|(name, literal, implicit, handler)| {
                let handler = Handler::sync(move |engine, state, parameters, runtime| {
                    handler(engine, state, parameters.unwrap_or(&Object::new()), runtime)
                });
                (name, literal, implicit, handler)
            });
    let asynchronous = [
        (
            "for-each",
            &["steps"][..],
            &[][..],
            Handler::asynchronous(|frame, state, parameters, runtime| {
                Box::pin(async move {
                    for_each(frame, state, parameters.unwrap_or(&Object::new()), runtime).await
                })
            }),
        ),
        (
            "branch",
            &["cases", "otherwise"][..],
            &["cases"][..],
            Handler::asynchronous(|frame, state, parameters, runtime| {
                Box::pin(async move {
                    branch(frame, state, parameters.unwrap_or(&Object::new()), runtime).await
                })
            }),
        ),
    ];
    for (name, literal, implicit, handler) in synchronous.chain(asynchronous) {
        updated.register(Closure {
            name: format!("core.{name}"),
            namespace: Some("core".into()),
            aliases: Vec::new(),
            literal_parameters: literal.iter().map(|value| (*value).into()).collect(),
            implicit_fields: implicit.iter().map(|value| (*value).into()).collect(),
            capabilities: Some(vec!["pure".into()]),
            handler,
            simulate: None,
        })?;
    }
    #[cfg(not(target_arch = "wasm32"))]
    runner_call::register(&mut updated)?;
    updated.register_input("init")?;
    *registry = updated;
    Ok(())
}

fn boolean(value: bool) -> Result<Option<Value>, String> {
    Ok(Some(Value::Bool(value)))
}

fn assign(
    _: &Engine,
    state: &mut Object,
    params: &Object,
    _: &Object,
) -> Result<Option<Value>, String> {
    let target = params
        .get("target")
        .and_then(Value::as_str)
        .filter(|target| !target.is_empty())
        .ok_or("core.assign requires a \"target\" parameter.")?;
    safe_path(target, "core.assign target")?;
    let mut value = params.get("value").cloned();
    if let Some(value) = &value {
        assert_safe(value, "core.assign value", 0)?;
    }
    if truthy(params.get("merge")) {
        if let (Some(Value::Object(current)), Some(Value::Object(new))) =
            (get_path(state, target), &value)
        {
            let mut merged = Value::Object(current.clone());
            merge(&mut merged, Value::Object(new.clone()));
            value = Some(merged);
        }
    }
    set_path(state, target, value)?;
    Ok(get_path(state, target).cloned())
}

fn respond(
    _: &Engine,
    state: &mut Object,
    params: &Object,
    _: &Object,
) -> Result<Option<Value>, String> {
    let status = params
        .get("status")
        .filter(|status| !status.is_null())
        .map_or(200.0, |status| number(Some(status)));
    let mut response = Object::new();
    response.insert("status".into(), crate::values::json_number(status));
    for field in ["headers", "body"] {
        if let Some(value) = params.get(field) {
            response.insert(field.into(), value.clone());
        }
    }
    let response = Value::Object(response);
    state.insert("response".into(), response.clone());
    Ok(Some(response))
}

fn includes(
    _: &Engine,
    _: &mut Object,
    params: &Object,
    _: &Object,
) -> Result<Option<Value>, String> {
    let found = match (params.get("collection"), params.get("value")) {
        (Some(Value::Array(array)), Some(value)) => array.iter().any(|item| equal(item, value)),
        (Some(Value::Object(object)), Some(value)) => {
            object.values().any(|item| equal(item, value))
        }
        (Some(Value::String(string)), Some(Value::String(value))) => string.contains(value),
        _ => false,
    };
    boolean(found)
}

fn length(
    _: &Engine,
    state: &mut Object,
    params: &Object,
    _: &Object,
) -> Result<Option<Value>, String> {
    let value = if let Some(path) = params
        .get("target")
        .and_then(Value::as_str)
        .filter(|path| !path.is_empty())
    {
        safe_path(path, "core.length target")?;
        get_path(state, path)
    } else {
        params.get("value")
    };
    let size = match value {
        Some(Value::Array(array)) => array.len(),
        Some(Value::String(string)) => string.encode_utf16().count(),
        Some(Value::Object(object)) => object.len(),
        _ => 0,
    };
    Ok(Some(Value::from(size)))
}

async fn for_each(
    frame: crate::engine::Frame<'_>,
    state: &mut Object,
    params: &Object,
    runtime: &Object,
) -> Result<Option<Value>, String> {
    if let (Some(Value::Array(items)), Some(steps)) =
        (params.get("collection"), params.get("steps"))
    {
        let steps = parse_steps(Some(steps))?;
        if !steps.is_empty() {
            let bindings =
                ["currentItem", "currentIndex"].map(|key| (key, state.get(key).cloned()));
            let result = async {
                for (index, value) in items.iter().enumerate() {
                    state.insert("currentItem".into(), value.clone());
                    state.insert("currentIndex".into(), Value::from(index));
                    frame.run_steps(&steps, state, runtime, None).await?;
                }
                Ok::<(), String>(())
            }
            .await;
            for (key, previous) in bindings {
                if let Some(value) = previous {
                    state.insert(key.into(), value);
                } else {
                    state.shift_remove(key);
                }
            }
            result?;
        }
    }
    Ok(Some(Value::Object(state.clone())))
}

async fn branch(
    frame: crate::engine::Frame<'_>,
    state: &mut Object,
    params: &Object,
    runtime: &Object,
) -> Result<Option<Value>, String> {
    if let Some(Value::Array(cases)) = params.get("cases") {
        for case in cases {
            let steps = parse_steps(case.get("when"))?;
            if truthy(
                frame
                    .run_steps(&steps, state, runtime, None)
                    .await?
                    .as_ref(),
            ) {
                return frame
                    .run_steps(&parse_steps(case.get("then"))?, state, runtime, None)
                    .await;
            }
        }
    }
    if let Some(otherwise) = params.get("otherwise").filter(|value| truthy(Some(value))) {
        return frame
            .run_steps(&parse_steps(Some(otherwise))?, state, runtime, None)
            .await;
    }
    Ok(None)
}

pub(crate) fn equal(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => left.as_f64() == right.as_f64(),
        (Value::Array(left), Value::Array(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| equal(left, right))
        }
        (Value::Object(left), Value::Object(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .all(|(key, left)| right.get(key).is_some_and(|right| equal(left, right)))
        }
        _ => left == right,
    }
}
