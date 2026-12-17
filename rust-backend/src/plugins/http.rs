use crate::values::{js_string, number};
use crate::{Closure, Handler, Object, Registry};
use reqwest::{Client, Method, Url};
use serde_json::{json, Value};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

pub(super) fn register(registry: &mut Registry) -> Result<(), String> {
    registry.register_input("http")?;
    let client = Arc::new(OnceLock::new());
    registry.register(Closure {
        name: "http.request".into(),
        namespace: None,
        aliases: Vec::new(),
        literal_parameters: Vec::new(),
        implicit_fields: Vec::new(),
        capabilities: Some(vec!["network".into()]),
        handler: Handler::asynchronous(move |_, _, parameters, _| {
            let client = client.clone();
            Box::pin(async move {
                let client = client.get_or_init(|| Client::builder().no_proxy().build());
                let client = client.as_ref().map_err(|error| error.to_string())?;
                request(client, parameters.unwrap_or(&Object::new()))
                    .await
                    .map(Some)
            })
        }),
        simulate: None,
    })
}

async fn request(client: &Client, parameters: &Object) -> Result<Value, String> {
    let url = nonempty_string(parameters.get("url"))
        .ok_or("http.request requires a \"url\" parameter or default.")?;
    let url = if let Some(base) = nonempty_string(parameters.get("baseUrl")) {
        Url::parse(base)
            .and_then(|base| base.join(url))
            .map_err(|_| {
                format!("Failed to resolve URL \"{url}\" with base \"{base}\": Invalid URL")
            })?
    } else {
        Url::parse(url).map_err(|_| {
            if url.starts_with("http://") || url.starts_with("https://") {
                "Invalid URL".into()
            } else {
                format!("Invalid URL \"{url}\" and no baseUrl configured.")
            }
        })?
    };

    let timeout = parameters
        .get("timeoutMs")
        .filter(|value| {
            value.is_number() || value.as_str().is_some_and(|value| !value.trim().is_empty())
        })
        .map(|value| number(Some(value)))
        .filter(|value| value.is_finite() && *value > 0.0)
        .unwrap_or(30_000.0);
    let timeout_ms = if timeout > i32::MAX as f64 {
        1
    } else {
        (timeout as u64).max(1)
    };
    let method = nonempty_string(parameters.get("method"))
        .unwrap_or("GET")
        .to_ascii_uppercase();
    let method = Method::from_bytes(method.as_bytes())
        .map_err(|_| format!("'{method}' is not a valid HTTP method."))?;
    // Match Fetch's forbidden method list before making a network request.
    if matches!(method.as_str(), "CONNECT" | "TRACE" | "TRACK") {
        return Err(format!("'{method}' HTTP method is unsupported."));
    }
    let mut request = client
        .request(method.clone(), url.clone())
        .timeout(Duration::from_millis(timeout_ms));
    let mut has_content_type = false;
    if let Some(headers) = parameters.get("headers").and_then(Value::as_object) {
        for (name, value) in headers.iter().filter(|(_, value)| !value.is_null()) {
            request = request.header(name.as_str(), js_string(value));
            has_content_type |= name.eq_ignore_ascii_case("content-type");
        }
    }
    if let Some(body) = parameters.get("body").filter(|body| !body.is_null()) {
        if method == Method::GET || method == Method::HEAD {
            return Err("Request with GET/HEAD method cannot have body.".into());
        }
        let (body, content_type) = match body {
            Value::String(string) => (string.clone(), "text/plain;charset=UTF-8"),
            value => (value.to_string(), "application/json"),
        };
        request = request.body(body);
        if !has_content_type {
            request = request.header("content-type", content_type);
        }
    }

    let describe_error = |error: reqwest::Error| {
        if error.is_timeout() {
            format!("Request to {url} timed out after {timeout}ms")
        } else {
            "fetch failed".into()
        }
    };
    let response = request.send().await.map_err(describe_error)?;
    let status = response.status();
    let mut headers = Object::new();
    for name in response.headers().keys() {
        let value = response
            .headers()
            .get_all(name)
            .iter()
            .map(|entry| {
                entry
                    .as_bytes()
                    .iter()
                    .map(|byte| char::from(*byte))
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join(", ");
        headers.insert(name.as_str().into(), Value::String(value));
    }
    let raw = response.text().await.map_err(describe_error)?;
    let body = if !raw.is_empty()
        && headers
            .get("content-type")
            .and_then(Value::as_str)
            .is_some_and(|value| value.to_ascii_lowercase().contains("application/json"))
    {
        serde_json::from_str(&raw).map_err(|error| error.to_string())?
    } else {
        Value::String(raw)
    };
    if !status.is_success() {
        return Err(format!(
            "Request to {url} failed with status {}",
            status.as_u16()
        ));
    }
    Ok(json!({"status": status.as_u16(), "headers": headers, "body": body}))
}

fn nonempty_string(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
}
