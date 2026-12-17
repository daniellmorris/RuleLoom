use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;

type Secrets = HashMap<String, String>;

pub(crate) fn resolve(config: Option<&Value>, directory: &Path) -> Result<Secrets, String> {
    let mut secrets = Secrets::new();
    let Some(config) = config else {
        return Ok(secrets);
    };
    if let Some(dotenv) = config.get("dotenv") {
        let path = directory.join(dotenv.get("path").and_then(Value::as_str).unwrap_or(".env"));
        match read_text(&path, dotenv.get("encoding")) {
            Ok(text) => {
                for line in text
                    .lines()
                    .map(str::trim)
                    .filter(|line| !line.starts_with('#'))
                {
                    let Some((key, value)) = line.split_once('=') else {
                        continue;
                    };
                    let key = key.trim();
                    if key.is_empty() || ["__proto__", "constructor", "prototype"].contains(&key) {
                        continue;
                    }
                    let value = value.trim();
                    let value = value.strip_prefix(['\'', '"']).unwrap_or(value);
                    let value = value.strip_suffix(['\'', '"']).unwrap_or(value);
                    secrets.insert(key.into(), value.into());
                }
            }
            Err(error) if dotenv.get("required") == Some(&Value::Bool(true)) => {
                return Err(format!(
                    "Failed to load dotenv file at {}: {error}",
                    path.display()
                ));
            }
            Err(_) => {}
        }
    }
    if let Some(inline) = config.get("inline").and_then(Value::as_object) {
        for (key, value) in inline {
            secrets.insert(
                key.clone(),
                value
                    .as_str()
                    .ok_or("Inline secrets must be strings.")?
                    .into(),
            );
        }
    }
    if let Some(env) = config.get("env").and_then(Value::as_object) {
        for (key, value) in env {
            if let Ok(value) = std::env::var(
                value
                    .as_str()
                    .ok_or("Secret environment names must be strings.")?,
            ) {
                secrets.insert(key.clone(), value);
            }
        }
    }
    if let Some(files) = config.get("files").and_then(Value::as_array) {
        for file in files {
            let key = file
                .get("key")
                .and_then(Value::as_str)
                .ok_or("File secret requires a key.")?;
            let path = file
                .get("path")
                .and_then(Value::as_str)
                .ok_or("File secret requires a path.")?;
            let value = read_text(&directory.join(path), file.get("encoding"))?;
            let value = value
                .strip_suffix("\r\n")
                .or_else(|| value.strip_suffix('\n'))
                .unwrap_or(&value);
            secrets.insert(key.into(), value.into());
        }
    }
    Ok(secrets)
}

fn read_text(path: &Path, encoding: Option<&Value>) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|error| error.to_string())?;
    match encoding
        .and_then(Value::as_str)
        .unwrap_or("utf8")
        .to_ascii_lowercase()
        .as_str()
    {
        "utf8" | "utf-8" => Ok(String::from_utf8_lossy(&bytes).into_owned()),
        "latin1" | "binary" => Ok(bytes.into_iter().map(char::from).collect()),
        "ascii" => Ok(bytes
            .into_iter()
            .map(|byte| char::from(byte & 0x7f))
            .collect()),
        "utf16le" | "utf-16le" | "ucs2" | "ucs-2" => {
            let units: Vec<_> = bytes
                .as_chunks::<2>()
                .0
                .iter()
                .copied()
                .map(u16::from_le_bytes)
                .collect();
            Ok(String::from_utf16_lossy(&units))
        }
        other => Err(format!("Unsupported secret file encoding \"{other}\".")),
    }
}

pub(crate) fn apply(value: &mut Value, secrets: &Secrets) -> Result<(), String> {
    match value {
        Value::Array(array) => {
            for value in array {
                apply(value, secrets)?;
            }
        }
        Value::Object(object) => {
            for value in object.values_mut() {
                apply(value, secrets)?;
            }
        }
        Value::String(source) => {
            let mut output = String::new();
            let mut remaining = source.as_str();
            while let Some((before, token)) = remaining.split_once("${secrets.") {
                output.push_str(before);
                let Some((key, after)) = token.split_once('}') else {
                    output.push_str("${secrets.");
                    remaining = token;
                    break;
                };
                if !key.is_empty()
                    && key
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
                {
                    output.push_str(
                        secrets
                            .get(key)
                            .ok_or_else(|| format!("Secret \"{key}\" is not defined"))?,
                    );
                    remaining = after;
                } else {
                    output.push_str("${secrets.");
                    remaining = token;
                }
            }
            output.push_str(remaining);
            *source = output;
        }
        _ => {}
    }
    Ok(())
}
