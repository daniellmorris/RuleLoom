use crate::values::{assert_safe, js_string, merge_objects, safe_path, set_path, truthy};
use crate::{Closure, Object, Registry};
use reqwest::blocking::Client;
use reqwest::{redirect, Url};
use serde_json::{json, Value};
use std::sync::OnceLock;
use std::time::Duration;

pub(super) fn register(registry: &mut Registry) -> Result<(), String> {
    let client = OnceLock::new();
    registry.register(Closure {
        name: "core.runner-call".into(),
        namespace: Some("core".into()),
        aliases: Vec::new(),
        literal_parameters: Vec::new(),
        implicit_fields: Vec::new(),
        capabilities: Some(vec!["network".into()]),
        handler: crate::Handler::sync(move |_, state, parameters, runtime| {
            let empty = Object::new();
            let parameters = parameters.unwrap_or(&empty);
            let client = client.get_or_init(|| {
                Client::builder()
                    .no_proxy()
                    .redirect(redirect::Policy::none())
                    .build()
            });
            let client = client.as_ref().map_err(|error| error.to_string())?;
            let result = call(client, parameters, runtime)?;
            if let Some(downstream) = result
                .get("state")
                .filter(|value| value.is_object() || value.is_array())
            {
                if parameters.get("mergeState") == Some(&Value::Bool(true)) {
                    if let Some(object) = downstream.as_object() {
                        assert_safe(downstream, "Downstream runner state", 0)?;
                        merge_objects(state, object.clone());
                    }
                } else if let Some(path) = parameters
                    .get("mergeState")
                    .and_then(Value::as_str)
                    .filter(|path| !path.is_empty())
                {
                    safe_path(path, "Runner mergeState path")?;
                    set_path(state, path, Some(downstream.clone()))?;
                }
            }
            Ok(Some(result))
        }),
        simulate: None,
    })
}

fn call(client: &Client, params: &Object, runtime: &Object) -> Result<Value, String> {
    let flow = params
        .get("flow")
        .and_then(Value::as_str)
        .filter(|flow| !flow.is_empty())
        .ok_or("core.runner-call requires a \"flow\" parameter.")?;
    let url = endpoint(params)?;
    let timeout = params
        .get("timeoutMs")
        .and_then(Value::as_u64)
        .unwrap_or(5000)
        .max(1);
    let retries = params.get("retries").and_then(Value::as_u64).unwrap_or(0);
    let depth = runtime
        .get("callDepth")
        .and_then(Value::as_u64)
        .unwrap_or(0)
        .saturating_add(1);
    let max_depth = params
        .get("maxCallDepth")
        .and_then(Value::as_u64)
        .unwrap_or(8)
        .max(1);
    let mut body = json!({"flow": flow, "simulate": truthy(params.get("simulate")), "trace": params.get("trace") != Some(&Value::Bool(false))});
    for key in ["state", "payload"] {
        if let Some(value) = params.get(key) {
            body[key] = value.clone();
        }
    }

    let send = || -> Result<Value, String> {
        if depth > max_depth {
            return Err(format!("Runner call depth exceeds {max_depth}."));
        }
        let mut request = client
            .post(url.clone())
            .timeout(Duration::from_millis(timeout))
            .header("content-type", "application/json")
            .header("x-ruleloom-call-depth", depth)
            .body(body.to_string());
        if let Some(id) = runtime.get("requestId").and_then(Value::as_str) {
            request = request.header("x-ruleloom-request-id", id);
        }
        if let Some(auth) = params.get("auth") {
            if let Some(token) = auth.as_str() {
                request = request.bearer_auth(token);
            } else {
                if let Some(headers) = auth.get("headers").and_then(Value::as_object) {
                    for (key, value) in headers {
                        if ![
                            "content-type",
                            "x-ruleloom-call-depth",
                            "x-ruleloom-request-id",
                        ]
                        .iter()
                        .any(|restricted| key.eq_ignore_ascii_case(restricted))
                        {
                            request = request.header(key.as_str(), js_string(value));
                        }
                    }
                }
                if auth.get("type").and_then(Value::as_str) == Some("basic") {
                    let username = auth.get("username").and_then(Value::as_str).unwrap_or("");
                    let password = auth.get("password").and_then(Value::as_str).unwrap_or("");
                    request = request.basic_auth(username, Some(password));
                } else if let Some(token) = auth.get("token").and_then(Value::as_str) {
                    request = request.bearer_auth(token);
                }
            }
        }
        let map_error = |error: reqwest::Error| {
            if error.is_timeout() {
                format!("Runner call to {url} timed out after {timeout}ms.")
            } else {
                "fetch failed".into()
            }
        };
        let response = request.send().map_err(map_error)?;
        let status = response.status();
        if status.is_redirection() && response.headers().contains_key("location") {
            return Err("fetch failed".into());
        }
        let text = response.text().map_err(map_error)?;
        let data = serde_json::from_str::<Value>(&text).unwrap_or(Value::String(text));
        if !status.is_success() {
            let error = data.get("error");
            let reason = data
                .as_str()
                .filter(|message| !message.is_empty())
                .or_else(|| error.and_then(Value::as_str))
                .or_else(|| {
                    error
                        .and_then(|value| value.get("message"))
                        .and_then(Value::as_str)
                })
                .or_else(|| data.get("message").and_then(Value::as_str))
                .map(String::from)
                .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
            return Err(format!("Runner call to {url} failed: {reason}"));
        }
        if !data.is_object() && !data.is_array() {
            return Err(format!(
                "Runner call to {url} returned a non-object response."
            ));
        }
        Ok(data)
    };
    for attempt in 0..=retries {
        match send() {
            Ok(result) => return Ok(result),
            Err(reason) if attempt == retries => {
                let suffix = if retries == 0 { "" } else { "s" };
                return Err(format!(
                    "Runner call failed after {} attempt{suffix}: {reason}",
                    retries.saturating_add(1)
                ));
            }
            Err(_) => {}
        }
    }
    unreachable!()
}

fn endpoint(params: &Object) -> Result<Url, String> {
    let explicit = params.get("url").filter(|value| !value.is_null());
    let raw = explicit
        .or_else(|| params.get("host"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or("core.runner-call requires \"url\" or \"host\".")?
        .trim();
    if raw.is_empty() {
        return Err("core.runner-call requires a non-empty \"url\" or \"host\".".into());
    }
    let endpoint = if explicit.is_some() {
        raw.into()
    } else {
        format!("{}/__ruleloom/run", raw.trim_end_matches('/'))
    };
    let url = Url::parse(&endpoint).map_err(|_| "Invalid URL")?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!(
            "Runner call protocol \"{}:\" is not supported.",
            url.scheme()
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Runner call URLs cannot contain credentials. Use the auth parameter.".into());
    }
    let hostname = url.host_str().unwrap_or("");
    if url.scheme() == "http"
        && !matches!(hostname, "localhost" | "127.0.0.1" | "::1")
        && params.get("allowInsecureHttp") != Some(&Value::Bool(true))
    {
        return Err(
            "Runner calls require HTTPS unless allowInsecureHttp is enabled for a trusted host."
                .into(),
        );
    }
    let host = url
        .port()
        .map_or_else(|| hostname.to_owned(), |port| format!("{hostname}:{port}"));
    if let Some(allowed) = params.get("allowedHosts").and_then(Value::as_array) {
        if !allowed.is_empty()
            && !allowed.iter().any(|value| {
                value
                    .as_str()
                    .is_some_and(|value| value == host || value == hostname)
            })
        {
            return Err(format!("Runner call host \"{host}\" is not allowed."));
        }
    }
    Ok(url)
}
