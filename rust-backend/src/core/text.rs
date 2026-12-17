use super::CoreHandler;
use crate::values::{js_string, number, truthy};
use crate::Object;
use serde_json::{json, Value};
use unicode_normalization::UnicodeNormalization;

pub(super) const HANDLERS: &[(&str, CoreHandler)] = &[
    ("string-replace", |_, _, params, _| {
        let value = param_string(params, "value", "");
        let search = param_string(params, "search", "");
        let replacement = param_string(params, "replacement", "");
        let result = if search.is_empty() {
            value
        } else if truthy(params.get("regex")) {
            let flags = param_string(params, "flags", "g");
            let mut seen = Vec::new();
            for flag in flags.chars() {
                if !"dgimsuvy".contains(flag) || seen.contains(&flag) {
                    return Err(format!(
                        "Invalid flags supplied to RegExp constructor '{flags}'"
                    ));
                }
                seen.push(flag);
            }
            let regex = regress::Regex::with_flags(&search, flags.as_str())
                .map_err(|error| error.to_string())?;
            let mut output = String::new();
            let mut consumed = 0;
            for matched in regex.find_iter(&value) {
                if flags.contains('y') && matched.start() != consumed {
                    break;
                }
                output.push_str(&value[consumed..matched.start()]);
                let captures: Vec<_> = matched.groups().collect();
                output.push_str(&substitute(
                    &value,
                    matched.range(),
                    &replacement,
                    &captures,
                    Some(&matched),
                ));
                consumed = matched.end();
                if !flags.contains('g') {
                    break;
                }
            }
            output.push_str(&value[consumed..]);
            output
        } else if params.get("all") == Some(&Value::Bool(false)) {
            if let Some(index) = value.find(&search) {
                let range = index..index + search.len();
                let expanded = substitute(&value, range.clone(), &replacement, &[], None);
                format!(
                    "{}{}{}",
                    &value[..range.start],
                    expanded,
                    &value[range.end..]
                )
            } else {
                value
            }
        } else {
            value.replace(&search, &replacement)
        };
        Ok(Some(json!(result)))
    }),
    ("string-split", |_, _, params, _| {
        let value = param_string(params, "value", "");
        let separator = params.get("separator").map_or_else(String::new, js_string);
        let limit = number(params.get("limit"));
        let limit = if limit.is_finite() {
            limit.trunc().rem_euclid(4_294_967_296.0) as usize
        } else {
            usize::MAX
        };
        let values: Vec<Value> = if separator.is_empty() {
            value
                .chars()
                .take(limit)
                .map(|value| json!(value.to_string()))
                .collect()
        } else {
            value
                .split(&separator)
                .take(limit)
                .map(|value| json!(value))
                .collect()
        };
        Ok(Some(Value::Array(values)))
    }),
    ("string-slugify", |_, _, params, _| {
        let value = param_string(params, "value", "");
        let mut separator = param_string(params, "separator", "-");
        if separator.is_empty() {
            separator.push('-');
        }
        let mut output = String::new();
        let mut separating = false;
        for value in value
            .nfkd()
            .filter(|character| !('\u{0300}'..='\u{036f}').contains(character))
        {
            if value.is_ascii_alphanumeric() {
                if separating && !output.is_empty() {
                    output.push_str(&separator);
                }
                output.push(value);
                separating = false;
            } else {
                separating = true;
            }
        }
        if params.get("lower") != Some(&Value::Bool(false)) {
            output = output.to_lowercase();
        }
        Ok(Some(json!(output)))
    }),
];

fn param_string(params: &Object, name: &str, fallback: &str) -> String {
    params
        .get(name)
        .filter(|value| !value.is_null())
        .map_or_else(|| fallback.into(), js_string)
}

fn substitute(
    value: &str,
    range: std::ops::Range<usize>,
    template: &str,
    captures: &[Option<std::ops::Range<usize>>],
    matched: Option<&regress::Match>,
) -> String {
    let mut output = String::new();
    let mut remaining = template;
    while let Some((prefix, suffix)) = remaining.split_once('$') {
        output.push_str(prefix);
        remaining = suffix;
        match suffix.as_bytes().first() {
            Some(b'$') => output.push('$'),
            Some(b'&') => output.push_str(&value[range.clone()]),
            Some(b'`') => output.push_str(&value[..range.start]),
            Some(b'\'') => output.push_str(&value[range.end..]),
            Some(b'<')
                if matched.is_some_and(|matched| matched.named_groups().next().is_some()) =>
            {
                if let Some((name, rest)) = suffix[1..].split_once('>') {
                    if let Some(group) = matched.and_then(|matched| matched.named_group(name)) {
                        output.push_str(&value[group]);
                    }
                    remaining = rest;
                    continue;
                }
                output.push('$');
                continue;
            }
            Some(b'0'..=b'9') if !captures.is_empty() => {
                let first = usize::from(suffix.as_bytes()[0] - b'0');
                let second = suffix
                    .as_bytes()
                    .get(1)
                    .filter(|digit| digit.is_ascii_digit());
                let double = second.map(|digit| first * 10 + usize::from(digit - b'0'));
                let (index, count) = if let Some(index) =
                    double.filter(|index| *index > 0 && *index < captures.len())
                {
                    (index, 2)
                } else if first > 0 && first < captures.len() {
                    (first, 1)
                } else {
                    output.push('$');
                    continue;
                };
                if let Some(group) = &captures[index] {
                    output.push_str(&value[group.clone()]);
                }
                remaining = &suffix[count..];
                continue;
            }
            _ => {
                output.push('$');
                continue;
            }
        }
        remaining = &suffix[1..];
    }
    output.push_str(remaining);
    output
}
