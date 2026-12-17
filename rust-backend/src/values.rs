use crate::Object;
use serde_json::Value;
use std::borrow::Cow;
use std::sync::LazyLock;

pub(crate) fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(value)) => !value.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

const BLOCKED: &[&str] = &["__proto__", "prototype", "constructor"];

static PROPERTY: LazyLock<regress::Regex> = LazyLock::new(|| {
    regress::Regex::new(
        r#"[^.[\]]+|\[(?:(-?\d+(?:\.\d+)?)|(["'])((?:(?!\2)[^\\]|\\.)*?)\2)\]|(?=(?:\.|\[\])(?:\.|\[\]|$))"#,
    ).expect("valid property path pattern")
});
static ESCAPE: LazyLock<regress::Regex> =
    LazyLock::new(|| regress::Regex::new(r"\\(\\)?").expect("valid property escape pattern"));

fn segments(path: &str) -> Vec<Cow<'_, str>> {
    let leading = path.starts_with('.').then_some(Cow::Borrowed(""));
    leading
        .into_iter()
        .chain(PROPERTY.find_iter(path).map(|matched| {
            if let Some(quoted) = matched.group(3) {
                let text = &path[quoted];
                Cow::Owned(ESCAPE.replace_all(text, "$1"))
            } else if let Some(number) = matched.group(1) {
                Cow::Borrowed(&path[number])
            } else {
                Cow::Borrowed(matched.as_str(path))
            }
        }))
        .collect()
}

pub(crate) fn safe_path(path: &str, label: &str) -> Result<(), String> {
    if let Some(segment) = path
        .split(['.', '[', ']'])
        .find(|part| BLOCKED.contains(part))
    {
        return Err(format!("{label} contains blocked segment \"{segment}\"."));
    }
    if let Some(segment) = segments(path)
        .into_iter()
        .find(|part| BLOCKED.contains(&part.as_ref()))
    {
        return Err(format!("{label} contains blocked segment \"{segment}\"."));
    }
    Ok(())
}

pub(crate) fn assert_safe(value: &Value, label: &str, depth: usize) -> Result<(), String> {
    if depth > 100 {
        return Err(format!("{label} exceeds the maximum nesting depth."));
    }
    match value {
        Value::Object(object) => {
            for (key, entry) in object {
                if BLOCKED.contains(&key.as_str()) {
                    return Err(format!("{label} contains blocked key \"{key}\"."));
                }
                assert_safe(entry, label, depth + 1)?;
            }
        }
        Value::Array(array) => {
            for entry in array {
                assert_safe(entry, label, depth + 1)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn array_index(segment: &str) -> Option<usize> {
    let index: usize = segment.parse().ok()?;
    (index.to_string() == segment).then_some(index)
}

pub(crate) fn get_path<'a>(object: &'a Object, path: &str) -> Option<&'a Value> {
    if let Some(value) = object.get(path) {
        return Some(value);
    }
    let parts = segments(path);
    let (first, rest) = parts.split_first()?;
    let current = object.get(first.as_ref())?;
    get_parts(current, rest)
}

pub(crate) fn get_value_path<'a>(value: &'a Value, path: &str) -> Option<&'a Value> {
    get_parts(value, &segments(path))
}

fn get_parts<'a>(mut current: &'a Value, parts: &[Cow<'_, str>]) -> Option<&'a Value> {
    for segment in parts {
        let segment = segment.as_ref();
        current = match current {
            Value::Array(array) => array.get(array_index(segment)?)?,
            Value::Object(object) => object.get(segment)?,
            _ => return None,
        };
    }
    Some(current)
}

pub(crate) fn set_path(
    object: &mut Object,
    path: &str,
    value: Option<Value>,
) -> Result<(), String> {
    let parts = segments(path);
    let (first, rest) = match parts.split_first() {
        Some((first, rest)) if !object.contains_key(path) => (first.as_ref(), rest),
        _ => (path, &[][..]),
    };
    if rest.is_empty() {
        if let Some(value) = value {
            object.insert(first.into(), value);
        } else {
            object.shift_remove(first);
        }
        return Ok(());
    }
    set_value(object.entry(first).or_insert(Value::Null), rest, value)
}

fn set_value(
    current: &mut Value,
    parts: &[Cow<'_, str>],
    value: Option<Value>,
) -> Result<(), String> {
    let Some((key, rest)) = parts.split_first() else {
        *current = value.unwrap_or(Value::Null);
        return Ok(());
    };
    let key = key.as_ref();
    let index = array_index(key);
    if !current.is_array() && !current.is_object() {
        *current = if index.is_some() {
            Value::Array(Vec::new())
        } else {
            Value::Object(Object::new())
        };
    }
    match current {
        Value::Array(array) => {
            let Some(index) = index else {
                return Ok(());
            };
            if index >= 1_000_000 {
                return Err("State array index exceeds the maximum supported index.".into());
            }
            if index >= array.len() {
                array.resize(index + 1, Value::Null);
            }
            set_value(&mut array[index], rest, value)
        }
        Value::Object(object) if rest.is_empty() && value.is_none() => {
            object.shift_remove(key);
            Ok(())
        }
        Value::Object(object) => set_value(object.entry(key).or_insert(Value::Null), rest, value),
        _ => unreachable!(),
    }
}

pub(crate) fn merge(target: &mut Value, source: Value) {
    match source {
        Value::Object(source) => {
            if !target.is_object() {
                *target = Value::Object(Object::new());
            }
            merge_objects(target.as_object_mut().unwrap(), source);
        }
        Value::Array(source) => {
            if !target.is_array() {
                *target = Value::Array(Vec::new());
            }
            let target = target.as_array_mut().unwrap();
            for (index, value) in source.into_iter().enumerate() {
                if let Some(current) = target.get_mut(index) {
                    merge(current, value);
                } else {
                    target.push(value);
                }
            }
        }
        source => *target = source,
    }
}

pub(crate) fn merge_objects(target: &mut Object, source: Object) {
    for (key, value) in source {
        merge(target.entry(key).or_insert(Value::Null), value);
    }
}

pub(crate) fn js_string(value: &Value) -> String {
    match value {
        Value::String(value) => value.clone(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(array) => array
            .iter()
            .map(|value| {
                if value.is_null() {
                    String::new()
                } else {
                    js_string(value)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Number(value) => value
            .as_f64()
            .map_or_else(|| value.to_string(), |number| number.to_string()),
        value => value.to_string(),
    }
}

pub(crate) fn resolve(
    value: &Value,
    state: &Object,
    runtime: &Object,
    parameters: &Object,
) -> Result<Option<Value>, String> {
    match value {
        Value::String(value) => {
            let lookup = |path: &str| {
                let path = path.trim();
                safe_path(path, "Template path")?;
                let (object, path) = if let Some(path) = path.strip_prefix("state.") {
                    (state, path)
                } else if let Some(path) = path.strip_prefix("runtime.") {
                    (runtime, path)
                } else if let Some(path) = path.strip_prefix("parameters.") {
                    (parameters, path)
                } else if path.starts_with("params.") {
                    // The Node resolver keeps the short prefix in the lookup key.
                    (parameters, path)
                } else {
                    (state, path)
                };
                let found = get_path(object, path).cloned().or_else(|| {
                    let container = get_path(object, path.strip_suffix(".length")?)?;
                    match container {
                        Value::Array(values) => Some(Value::from(values.len())),
                        Value::String(value) => Some(Value::from(value.encode_utf16().count())),
                        _ => None,
                    }
                });
                Ok::<_, String>(found)
            };
            let mut output = String::new();
            let mut remaining = value.as_str();
            while let Some(start) = remaining.find("${") {
                let Some(end) = remaining[start + 2..].find('}').map(|end| start + 2 + end) else {
                    break;
                };
                if start + 2 == end {
                    output.push_str(&remaining[..=end]);
                    remaining = &remaining[end + 1..];
                    continue;
                }
                let found = lookup(&remaining[start + 2..end])?;
                if start == 0 && end + 1 == value.len() && output.is_empty() {
                    return Ok(found);
                }
                output.push_str(&remaining[..start]);
                if let Some(found) = found.filter(|value| !value.is_null()) {
                    output.push_str(&js_string(&found));
                }
                remaining = &remaining[end + 1..];
            }
            output.push_str(remaining);
            Ok(Some(Value::String(output)))
        }
        Value::Array(array) => {
            let values = array
                .iter()
                .map(|value| {
                    resolve(value, state, runtime, parameters)
                        .map(|value| value.unwrap_or(Value::Null))
                })
                .collect::<Result<Vec<_>, _>>()?;
            Ok(Some(Value::Array(values)))
        }
        Value::Object(object) => {
            let mut output = Object::new();
            for (key, value) in object {
                if let Some(value) = resolve(value, state, runtime, parameters)? {
                    output.insert(key.clone(), value);
                }
            }
            Ok(Some(Value::Object(output)))
        }
        _ => Ok(Some(value.clone())),
    }
}

pub(crate) fn number(value: Option<&Value>) -> f64 {
    match value {
        None | Some(Value::Object(_)) => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(value)) => {
            if *value {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::Number(value)) => value.as_f64().unwrap_or(f64::NAN),
        Some(value) => {
            let string = js_string(value);
            let string = string.trim();
            if string.is_empty() {
                return 0.0;
            }
            for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
                if string
                    .get(..2)
                    .is_some_and(|value| value.eq_ignore_ascii_case(prefix))
                {
                    return u64::from_str_radix(&string[2..], radix)
                        .map_or(f64::NAN, |value| value as f64);
                }
            }
            string.parse().unwrap_or(f64::NAN)
        }
    }
}

pub(crate) fn json_number(number: f64) -> Value {
    if number.fract() == 0.0 && number >= i64::MIN as f64 && number < i64::MAX as f64 {
        Value::from(number as i64)
    } else {
        Value::from(number)
    }
}
