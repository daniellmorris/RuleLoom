use super::{equal, CoreHandler};
use crate::values::{get_path, js_string, json_number, number, truthy};
use crate::Object;
use serde_json::Value;

pub(super) const HANDLERS: &[(&str, CoreHandler)] = &[
    ("collection-map", |_, _, params, _| {
        let output =
            items(params).map(|item| value_at(item, params).cloned().unwrap_or(Value::Null));
        Ok(Some(Value::Array(output.collect())))
    }),
    ("collection-filter", |_, _, params, _| {
        let filter = |item: &&Value| {
            let value = value_at(item, params);
            if value.is_none() && !truthy(params.get("includeMissing")) {
                return false;
            }
            let comparison = params.get("value");
            let eq = || match (value, comparison) {
                (Some(left), Some(right)) => equal(left, right),
                (left, right) => left == right,
            };
            match params.get("operator").and_then(Value::as_str) {
                Some("not-equals") => !eq(),
                Some("truthy") => truthy(value),
                Some("falsy") => !truthy(value),
                Some("greater-than") => number(value) > number(comparison),
                Some("less-than") => number(value) < number(comparison),
                Some("includes") => match (value, comparison) {
                    (Some(Value::Array(left)), Some(right)) => {
                        left.iter().any(|left| equal(left, right))
                    }
                    (Some(Value::String(left)), Some(Value::String(right))) => left.contains(right),
                    _ => false,
                },
                _ => eq(),
            }
        };
        Ok(Some(Value::Array(
            items(params).filter(filter).cloned().collect(),
        )))
    }),
    ("collection-reduce", |_, _, params, _| {
        let values: Vec<_> = items(params).map(|item| value_at(item, params)).collect();
        let numbers = values
            .iter()
            .map(|value| number(*value))
            .filter(|value| value.is_finite());
        let initial = params.get("initial").filter(|value| !value.is_null());
        let value = match params.get("operation").and_then(Value::as_str) {
            Some("count") => Value::from(values.len()),
            Some("join") => {
                let separator = params
                    .get("separator")
                    .filter(|value| !value.is_null())
                    .map_or_else(|| ",".into(), js_string);
                Value::String(
                    values
                        .into_iter()
                        .map(|value| {
                            value
                                .filter(|value| !value.is_null())
                                .map_or_else(String::new, js_string)
                        })
                        .collect::<Vec<_>>()
                        .join(&separator),
                )
            }
            Some("product") => json_number(numbers.fold(
                initial.map_or(1.0, |value| number(Some(value))),
                |left, right| left * right,
            )),
            Some("min") => numbers
                .reduce(f64::min)
                .map_or_else(|| initial.cloned().unwrap_or(Value::Null), json_number),
            Some("max") => numbers
                .reduce(f64::max)
                .map_or_else(|| initial.cloned().unwrap_or(Value::Null), json_number),
            _ => json_number(numbers.fold(
                initial.map_or(0.0, |value| number(Some(value))),
                |left, right| left + right,
            )),
        };
        Ok(Some(value))
    }),
    ("math-add", |_, _, params, _| {
        let values = operands(params, "math-add")?;
        Ok(Some(json_number(
            values.into_iter().fold(0.0, |left, right| left + right),
        )))
    }),
    ("math-subtract", |_, _, params, _| {
        let values = operands(params, "math-subtract")?;
        Ok(Some(json_number(
            values
                .into_iter()
                .reduce(|left, right| left - right)
                .unwrap_or(0.0),
        )))
    }),
    ("math-multiply", |_, _, params, _| {
        let values = operands(params, "math-multiply")?;
        Ok(Some(json_number(
            values.into_iter().fold(1.0, |left, right| left * right),
        )))
    }),
    ("math-divide", |_, _, params, _| {
        let values = operands(params, "math-divide")?;
        if values.iter().skip(1).any(|value| *value == 0.0) {
            return Err("core.math-divide cannot divide by zero.".into());
        }
        Ok(Some(json_number(
            values
                .into_iter()
                .reduce(|left, right| left / right)
                .unwrap_or(0.0),
        )))
    }),
    ("math-round", |_, _, params, _| {
        let values = operands(params, "math-round")?;
        let precision = params
            .get("precision")
            .filter(|value| !value.is_null())
            .map_or(0.0, |value| number(Some(value)));
        let factor = 10.0_f64.powf(precision);
        let scaled = values.first().copied().unwrap_or(0.0) * factor;
        let floor = scaled.floor();
        let rounded = if scaled - floor < 0.5 {
            floor
        } else {
            floor + 1.0
        };
        Ok(Some(json_number(rounded / factor)))
    }),
];

fn items(params: &Object) -> Box<dyn Iterator<Item = &Value> + '_> {
    match params.get("collection") {
        Some(Value::Array(items)) => Box::new(items.iter()),
        Some(Value::Object(items)) => Box::new(items.values()),
        _ => Box::new(std::iter::empty()),
    }
}

fn value_at<'a>(item: &'a Value, params: &Object) -> Option<&'a Value> {
    let Some(path) = params
        .get("path")
        .and_then(Value::as_str)
        .filter(|path| !path.is_empty())
    else {
        return Some(item);
    };
    match item {
        Value::Object(object) => get_path(object, path),
        Value::Array(_) => crate::values::get_value_path(item, path),
        _ => None,
    }
}

fn operands(params: &Object, name: &str) -> Result<Vec<f64>, String> {
    let values: Vec<_> = if let Some(Value::Array(values)) = params.get("values") {
        values.iter().map(|value| number(Some(value))).collect()
    } else {
        ["left", "right"]
            .into_iter()
            .filter_map(|key| params.get(key))
            .map(|value| number(Some(value)))
            .collect()
    };
    if values.iter().any(|value| !value.is_finite()) {
        return Err(format!("core.{name} requires finite numeric inputs."));
    }
    Ok(values)
}
