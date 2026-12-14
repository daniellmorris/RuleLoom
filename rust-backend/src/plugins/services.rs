use crate::values::js_string;
use crate::{Closure, Object, Registry};
use reqwest::blocking::{Client, RequestBuilder};
use reqwest::Url;
use serde_json::{json, Value};
use std::sync::OnceLock;

pub(super) fn register_notion(registry: &mut Registry) -> Result<(), String> {
    add(registry, "notion.createPage", |client, parameters| {
        let database = required(parameters, "databaseId")?;
        let mut body = json!({"parent": {"database_id": database}});
        if let Some(properties) = parameters.get("properties") {
            body["properties"] = properties.clone();
        }
        notion(client, parameters, notion_url(&["pages"])?).send(body)
    })?;
    add(registry, "notion.queryDatabase", |client, parameters| {
        let database = required(parameters, "databaseId")?;
        let body = Value::Object(selected(parameters, &["filter", "sorts"]));
        notion(
            client,
            parameters,
            notion_url(&["databases", database, "query"])?,
        )
        .send(body)
    })
}

pub(super) fn register_slack(registry: &mut Registry) -> Result<(), String> {
    add(registry, "slack.postMessage", |client, parameters| {
        let token = parameters
            .get("token")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or("Slack token missing (provide param token via secrets/params)")?;
        let mut body = form_urlencoded::Serializer::new(String::new());
        for (key, value) in selected(parameters, &["channel", "text", "thread_ts", "blocks"]) {
            if !value.is_null() {
                let value = if value.is_array() || value.is_object() {
                    value.to_string()
                } else {
                    js_string(&value)
                };
                body.append_pair(&key, &value);
            }
        }
        let (status, mut data, headers) = receive_with_headers(
            client
                .post(provider_url("https://slack.com/api/chat.postMessage")?)
                .bearer_auth(token)
                .header("content-type", "application/x-www-form-urlencoded")
                .body(body.finish()),
        )?;
        if !(200..300).contains(&status) {
            return Err(format!(
                "An HTTP protocol error occurred: statusCode = {status}"
            ));
        }
        if data.get("ok") != Some(&Value::Bool(true)) {
            let error = data
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("undefined");
            return Err(format!("An API error occurred: {error}"));
        }
        if data.get("response_metadata").is_none() {
            data["response_metadata"] = json!({});
        }
        if let Some(metadata) = data["response_metadata"].as_object_mut() {
            for (header, key) in [
                ("x-oauth-scopes", "scopes"),
                ("x-accepted-oauth-scopes", "acceptedScopes"),
            ] {
                if let Some(value) = headers.get(header).and_then(|value| value.to_str().ok()) {
                    metadata.insert(
                        key.into(),
                        json!(value.split(',').map(str::trim).collect::<Vec<_>>()),
                    );
                }
            }
            if let Some(seconds) = headers
                .get("retry-after")
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.trim().parse::<i64>().ok())
            {
                metadata.insert("retryAfter".into(), json!(seconds));
            }
        }
        Ok(data)
    })
}

type Operation = fn(&Client, &Object) -> Result<Value, String>;

pub(super) fn add(registry: &mut Registry, name: &str, operation: Operation) -> Result<(), String> {
    let client = OnceLock::new();
    registry.register(Closure {
        name: name.into(),
        namespace: None,
        aliases: Vec::new(),
        literal_parameters: Vec::new(),
        implicit_fields: Vec::new(),
        capabilities: Some(vec!["network".into()]),
        handler: crate::Handler::sync(move |_, _, parameters, _| {
            let client = client.get_or_init(|| {
                Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .build()
            });
            let client = client.as_ref().map_err(|error| error.to_string())?;
            operation(client, parameters.unwrap_or(&Object::new())).map(Some)
        }),
        simulate: None,
    })
}

pub(super) fn required<'a>(parameters: &'a Object, name: &str) -> Result<&'a str, String> {
    parameters
        .get(name)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("Missing required parameter \"{name}\"."))
}

pub(super) fn selected(parameters: &Object, fields: &[&str]) -> Object {
    fields
        .iter()
        .filter_map(|&key| parameters.get(key).map(|value| (key.into(), value.clone())))
        .collect()
}

fn notion_url(segments: &[&str]) -> Result<Url, String> {
    let mut url = provider_url("https://api.notion.com/v1")?;
    url.path_segments_mut()
        .map_err(|_| "Invalid Notion endpoint.")?
        .extend(segments);
    Ok(url)
}

fn notion(client: &Client, parameters: &Object, url: Url) -> NotionRequest {
    let mut request = client
        .post(url)
        .header("notion-version", "2022-06-28")
        .header("content-type", "application/json")
        .timeout(std::time::Duration::from_secs(60));
    if let Some(auth) = parameters.get("token").and_then(Value::as_str) {
        request = request.bearer_auth(auth);
    }
    NotionRequest(request)
}

struct NotionRequest(RequestBuilder);

impl NotionRequest {
    fn send(self, body: Value) -> Result<Value, String> {
        let (status, data) = receive(self.0.body(body.to_string()))?;
        if (200..300).contains(&status) {
            return Ok(data);
        }
        Err(data
            .get("message")
            .and_then(Value::as_str)
            .map(String::from)
            .unwrap_or_else(|| format!("Request to Notion API failed with status: {status}")))
    }
}

// Route the provider origins to a loopback fixture in differential tests.
pub(super) fn provider_url(endpoint: &str) -> Result<Url, String> {
    let url = Url::parse(endpoint).map_err(|error| error.to_string())?;
    let Ok(origin) = std::env::var("RULELOOM_TEST_PROVIDER_ORIGIN") else {
        return Ok(url);
    };
    let mut local = Url::parse(&origin).map_err(|_| "Invalid provider fixture origin.")?;
    if local.scheme() != "http" || local.host_str() != Some("127.0.0.1") {
        return Err("Provider fixture origin must be HTTP on 127.0.0.1.".into());
    }
    local.set_path(url.path());
    local.set_query(url.query());
    Ok(local)
}

pub(super) fn receive(request: RequestBuilder) -> Result<(u16, Value), String> {
    receive_with_headers(request).map(|(status, body, _)| (status, body))
}

fn receive_with_headers(
    request: RequestBuilder,
) -> Result<(u16, Value, reqwest::header::HeaderMap), String> {
    let response = request
        .send()
        .map_err(|error| error.without_url().to_string())?;
    let status = response.status().as_u16();
    let headers = response.headers().clone();
    let text = response
        .text()
        .map_err(|error| error.without_url().to_string())?;
    let data = serde_json::from_str(&text).map_err(|error| error.to_string())?;
    Ok((status, data, headers))
}
