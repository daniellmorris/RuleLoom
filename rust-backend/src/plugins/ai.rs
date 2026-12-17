use super::services::{add, receive, selected};
use crate::values::{js_string, truthy};
use crate::{Object, Registry};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use reqwest::blocking::Client;
use serde_json::{json, Value};
use std::time::Duration;

pub(super) fn register_openai(registry: &mut Registry) -> Result<(), String> {
    add(registry, "openai.chatCompletion", |client, params| {
        let key = params
            .get("apiKey")
            .and_then(Value::as_str)
            .map(String::from)
            .or_else(|| std::env::var("OPENAI_API_KEY").ok())
            .filter(|key| !key.is_empty())
            .ok_or("The OPENAI_API_KEY environment variable is missing or empty.")?;
        openai(
            client,
            "chat/completions",
            &key,
            Value::Object(selected(
                params,
                &[
                    "model",
                    "messages",
                    "temperature",
                    "tools",
                    "tool_choice",
                    "parallel_tool_calls",
                ],
            )),
        )
    })
}

pub(super) fn register_ai(registry: &mut Registry) -> Result<(), String> {
    add(registry, "ai.generate", generate)?;
    add(registry, "ai.extract", |client, params| {
        let mut params = selected(
            params,
            &[
                "provider",
                "model",
                "system",
                "prompt",
                "input",
                "schema",
                "apiKey",
                "providerOptions",
            ],
        );
        params.entry("prompt").or_insert_with(|| json!("Extract structured data from the input. Return only JSON matching the requested schema."));
        params.insert("responseFormat".into(), json!("json"));
        let generated = generate(client, &params)?;
        Ok(generated
            .get("json")
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or(generated))
    })?;
    add(registry, "ai.classify", |client, params| {
        let labels = params
            .get("labels")
            .and_then(Value::as_array)
            .filter(|labels| !labels.is_empty())
            .ok_or("ai.classify requires at least one label.")?
            .iter()
            .map(js_string)
            .collect::<Vec<_>>();
        let mut params = selected(
            params,
            &[
                "provider",
                "model",
                "system",
                "prompt",
                "input",
                "apiKey",
                "providerOptions",
            ],
        );
        params.entry("prompt").or_insert_with(|| {
            json!(format!(
                "Classify the input as one of: {}. Return JSON.",
                labels.join(", ")
            ))
        });
        params.insert("responseFormat".into(), json!("json"));
        params.insert(
            "schema".into(),
            json!({
                "type": "object", "required": ["label"], "properties": {
                    "label": {"type": "string", "enum": labels},
                    "confidence": {"type": "number"}, "reason": {"type": "string"}
                }
            }),
        );
        let generated = generate(client, &params)?;
        Ok(generated
            .get("json")
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or_else(|| json!({"label": labels[0], "confidence": 0, "raw": generated})))
    })?;
    add(registry, "ai.embed", embed)
}

fn provider(params: &Object) -> Result<&str, String> {
    let provider = params
        .get("provider")
        .and_then(Value::as_str)
        .unwrap_or("mock");
    if ["mock", "openai"].contains(&provider) {
        Ok(provider)
    } else {
        Err(format!("Unknown AI provider \"{provider}\"."))
    }
}

fn generate(client: &Client, params: &Object) -> Result<Value, String> {
    let wants_json = params.get("responseFormat").and_then(Value::as_str) == Some("json")
        || truthy(params.get("schema"));
    let model = params.get("model").filter(|value| !value.is_null());
    if provider(params)? == "mock" {
        let rendered = params
            .get("prompt")
            .and_then(Value::as_str)
            .map(String::from)
            .or_else(|| params.get("input").map(render_input))
            .or_else(|| {
                params
                    .get("messages")
                    .and_then(Value::as_array)
                    .map(|messages| {
                        messages
                            .iter()
                            .map(|message| {
                                let role = message
                                    .get("role")
                                    .map_or_else(|| "undefined".into(), js_string);
                                let content = message
                                    .get("content")
                                    .map_or_else(|| "undefined".into(), js_string);
                                format!("{role}: {content}")
                            })
                            .collect::<Vec<_>>()
                            .join("\n")
                    })
            })
            .unwrap_or_default();
        let text = format!("mock:{rendered}");
        let mut result = json!({"text": text, "model": model.cloned().unwrap_or_else(|| json!("mock")), "usage": {"inputTokens": 0, "outputTokens": 0}});
        if wants_json {
            result["json"] = mock_schema(params.get("schema"), &text);
        }
        return Ok(result);
    }

    let messages = match params
        .get("messages")
        .and_then(Value::as_array)
        .filter(|messages| !messages.is_empty())
    {
        Some(messages) => messages.clone(),
        None => {
            let mut messages = Vec::new();
            if let Some(system) = params.get("system").filter(|value| truthy(Some(value))) {
                messages.push(json!({"role": "system", "content": system}));
            }
            let content = params
                .get("prompt")
                .filter(|value| !value.is_null())
                .cloned()
                .unwrap_or_else(|| {
                    json!(params.get("input").map(render_input).unwrap_or_default())
                });
            messages.push(json!({"role": "user", "content": content}));
            messages
        }
    };
    let mut payload = Object::from_iter([
        (
            "model".into(),
            model.cloned().unwrap_or_else(|| json!("gpt-4o-mini")),
        ),
        ("messages".into(), json!(messages)),
    ]);
    for (target, source) in [
        ("temperature", "temperature"),
        ("max_tokens", "maxOutputTokens"),
    ] {
        if let Some(value) = params.get(source) {
            payload.insert(target.into(), value.clone());
        }
    }
    if wants_json {
        payload.insert("response_format".into(), json!({"type": "json_object"}));
    }
    overrides(&mut payload, params);
    let raw = openai(
        client,
        "chat/completions",
        key(params)?,
        Value::Object(payload),
    )?;
    let text = raw
        .pointer("/choices/0/message/content")
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut result = json!({"text": text, "raw": raw});
    if wants_json {
        if let Ok(value) = serde_json::from_str::<Value>(text) {
            result["json"] = value;
        }
    }
    for key in ["usage", "model"] {
        if let Some(value) = raw.get(key) {
            result[key] = value.clone();
        }
    }
    Ok(result)
}

fn embed(client: &Client, params: &Object) -> Result<Value, String> {
    let model = params.get("model").filter(|value| !value.is_null());
    if provider(params)? == "mock" {
        let input = params
            .get("input")
            .ok_or("Mock embeddings require text input.")?;
        let inputs = input
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or(std::slice::from_ref(input));
        let embeddings = inputs
            .iter()
            .map(|value| {
                let value = value
                    .as_str()
                    .ok_or("Mock embeddings require text input.")?;
                let code = value.chars().fold(0, |code, character| {
                    let mut units = [0; 2];
                    (code + usize::from(character.encode_utf16(&mut units)[0])) % 997
                });
                Ok::<_, &str>(json!([
                    code as f64 / 997.0,
                    value.encode_utf16().count() as f64 / 1000.0,
                    (value.split_whitespace().count() % 100) as f64 / 100.0
                ]))
            })
            .collect::<Result<Vec<_>, _>>()?;
        return Ok(
            json!({"embeddings": embeddings, "model": model.cloned().unwrap_or_else(|| json!("mock-embedding")), "usage": {"inputTokens": 0}}),
        );
    }
    let mut payload = selected(params, &["input"]);
    payload.insert(
        "model".into(),
        model
            .cloned()
            .unwrap_or_else(|| json!("text-embedding-3-small")),
    );
    overrides(&mut payload, params);
    let decode = !truthy(payload.get("encoding_format"));
    if decode {
        payload.insert("encoding_format".into(), json!("base64"));
    }
    let mut raw = openai(client, "embeddings", key(params)?, Value::Object(payload))?;
    if decode {
        if let Some(data) = raw.get_mut("data").and_then(Value::as_array_mut) {
            for item in data {
                let encoded = item.get("embedding").and_then(Value::as_str).unwrap_or("");
                let bytes = STANDARD
                    .decode(encoded)
                    .map_err(|_| "Invalid OpenAI embedding encoding.")?;
                if bytes.len() % 4 != 0 {
                    return Err("Invalid OpenAI embedding length.".into());
                }
                let values: Vec<_> = bytes
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .map(|bytes| f64::from(f32::from_le_bytes(*bytes)))
                    .collect();
                item["embedding"] = json!(values);
            }
        }
    }
    let embeddings: Vec<_> = raw
        .get("data")
        .and_then(Value::as_array)
        .ok_or("OpenAI response did not provide embeddings.")?
        .iter()
        .map(|value| value.get("embedding").cloned().unwrap_or(Value::Null))
        .collect();
    let mut result = json!({"embeddings": embeddings, "raw": raw});
    for key in ["usage", "model"] {
        if let Some(value) = raw.get(key) {
            result[key] = value.clone();
        }
    }
    Ok(result)
}

fn render_input(value: &Value) -> String {
    value
        .as_str()
        .map_or_else(|| value.to_string(), String::from)
}

fn mock_schema(schema: Option<&Value>, text: &str) -> Value {
    let Some(properties) = schema
        .filter(|schema| schema.get("type").and_then(Value::as_str) == Some("object"))
        .and_then(|schema| schema.get("properties"))
        .and_then(Value::as_object)
    else {
        return json!({"text": text});
    };
    let output = properties
        .iter()
        .map(|(name, field)| {
            let first = field
                .get("enum")
                .and_then(Value::as_array)
                .and_then(|values| values.first());
            let value =
                first
                    .cloned()
                    .unwrap_or_else(|| match field.get("type").and_then(Value::as_str) {
                        Some("integer" | "number") => json!(0),
                        Some("boolean") => json!(false),
                        Some("array") => json!([]),
                        Some("object") => json!({}),
                        _ => json!(format!("mock-{name}")),
                    });
            (name.clone(), value)
        })
        .collect();
    Value::Object(output)
}

fn overrides(payload: &mut Object, params: &Object) {
    if let Some(options) = params.get("providerOptions").and_then(Value::as_object) {
        payload.extend(options.clone());
    }
}

fn key(params: &Object) -> Result<&str, String> {
    params
        .get("apiKey")
        .and_then(Value::as_str)
        .filter(|key| !key.is_empty())
        .ok_or_else(|| "OpenAI provider requires \"apiKey\" or a resolved secret value.".into())
}

fn openai(client: &Client, path: &str, key: &str, payload: Value) -> Result<Value, String> {
    let base = std::env::var("OPENAI_BASE_URL")
        .ok()
        .filter(|url| !url.is_empty())
        .unwrap_or_else(|| "https://api.openai.com/v1".into());
    let endpoint = format!("{}/{path}", base.trim_end_matches('/'));
    let payload = payload.to_string();
    for attempt in 0..3 {
        let mut request = client
            .post(&endpoint)
            .bearer_auth(key)
            .header("content-type", "application/json")
            .timeout(Duration::from_secs(600))
            .body(payload.clone());
        for (env, name) in [
            ("OPENAI_ORG_ID", "openai-organization"),
            ("OPENAI_PROJECT_ID", "openai-project"),
        ] {
            if let Ok(value) = std::env::var(env) {
                request = request.header(name, value);
            }
        }
        match receive(request) {
            Ok((status, result)) if (200..300).contains(&status) => return Ok(result),
            Ok((status, _))
                if attempt < 2 && (matches!(status, 408 | 409 | 429) || status >= 500) => {}
            Ok((status, result)) => {
                let message = result
                    .get("error")
                    .and_then(|error| error.get("message"))
                    .and_then(Value::as_str);
                return Err(message.map_or_else(
                    || status.to_string(),
                    |message| format!("{status} {message}"),
                ));
            }
            Err(error) if attempt == 2 => return Err(error),
            Err(_) => {}
        }
        std::thread::sleep(Duration::from_millis(500 << attempt));
    }
    unreachable!()
}
