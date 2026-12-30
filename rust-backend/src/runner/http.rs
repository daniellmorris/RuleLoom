use super::MountedAdminSession;
use crate::values::{js_string, truthy};
use crate::{Engine, Object};
use axum::body::{to_bytes, Body};
use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock};
use subtle::ConstantTimeEq;

static REQUEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);

pub(super) struct HttpService {
    pub engine: Arc<Engine>,
    pub inputs: Vec<HttpInput>,
    pub metadata: Option<Value>,
}

pub(super) struct HttpInput {
    pub address: std::net::SocketAddr,
    base: String,
    config: Object,
    id: Option<String>,
    routes: Vec<HttpRoute>,
    limit: usize,
}

struct HttpRoute {
    method: String,
    path: RoutePath,
    flow: String,
    definition: Value,
}

impl HttpInput {
    pub(super) fn base(&self) -> &str {
        &self.base
    }

    pub(super) fn route_signatures(&self) -> impl Iterator<Item = (&str, &str, &str)> {
        self.routes.iter().map(|route| {
            (
                route.method.as_str(),
                route.path.signature.as_str(),
                route.definition["path"].as_str().unwrap_or_default(),
            )
        })
    }

    pub fn parse(input: &Value, namespace: Option<&str>, mounted: bool) -> Result<Self, String> {
        let config = input
            .get("config")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let port = match config.get("port") {
            Some(port) => port
                .as_u64()
                .and_then(|port| u16::try_from(port).ok())
                .ok_or("Invalid HTTP input port.")?,
            None => 3000,
        };
        let host = match config.get("host") {
            Some(host) => host
                .as_str()
                .and_then(|host| host.parse::<std::net::IpAddr>().ok())
                .ok_or("HTTP input host must be an IPv4 or IPv6 address.")?,
            None => std::net::Ipv4Addr::UNSPECIFIED.into(),
        };
        let address = std::net::SocketAddr::new(host, port);
        let base = format!(
            "{}{}",
            prefix(namespace),
            prefix(config.get("basePath").and_then(Value::as_str))
        );
        let triggers = input
            .get("triggers")
            .and_then(Value::as_array)
            .filter(|array| !array.is_empty())
            .ok_or("HTTP input requires triggers.")?;
        let mut routes = Vec::new();
        for trigger in triggers {
            let method = trigger
                .get("method")
                .and_then(Value::as_str)
                .unwrap_or("post")
                .to_ascii_uppercase();
            if !["GET", "POST", "PATCH", "PUT", "DELETE", "HEAD", "OPTIONS"]
                .contains(&method.as_str())
            {
                return Err(format!("Invalid HTTP trigger method \"{method}\"."));
            }
            let path = trigger
                .get("path")
                .and_then(Value::as_str)
                .ok_or("HTTP trigger requires a path.")?;
            let path = format!("{base}/{}", path.trim().trim_start_matches('/'));
            let flow = trigger
                .get("flow")
                .and_then(Value::as_str)
                .ok_or("HTTP trigger requires a flow.")?
                .to_owned();
            routes.push(HttpRoute {
                method,
                path: RoutePath::compile(&path)?,
                flow,
                definition: trigger.clone(),
            });
        }
        if let Some(endpoint) = config
            .get("runnerEndpoint")
            .filter(|endpoint| endpoint.get("enabled") == Some(&Value::Bool(true)))
        {
            let admin_session = allows_admin_session(endpoint);
            let anonymous = endpoint["allowUnauthenticated"] == Value::Bool(true);
            let has_token = endpoint["token"]
                .as_str()
                .is_some_and(|token| !token.is_empty());
            if admin_session {
                if !mounted {
                    return Err(
                        "runnerEndpoint.allowAdminSession requires an orchestrator-mounted runner."
                            .into(),
                    );
                }
                if anonymous {
                    return Err("runnerEndpoint.allowAdminSession cannot be used with allowUnauthenticated.".into());
                }
                let has_allowlist = endpoint["allowedFlows"].as_array().is_some_and(|flows| {
                    !flows.is_empty()
                        && flows
                            .iter()
                            .all(|flow| flow.as_str().is_some_and(|flow| !flow.trim().is_empty()))
                });
                if !has_allowlist {
                    return Err(
                        "runnerEndpoint.allowAdminSession requires an explicit allowedFlows list."
                            .into(),
                    );
                }
            }
            if !has_token && !anonymous && !admin_session {
                return Err("runnerEndpoint requires a token unless allowUnauthenticated is explicitly true.".into());
            }
        }
        let limit = config
            .get("bodyLimit")
            .map_or(Ok(1024 * 1024), parse_limit)?;
        Ok(Self {
            address,
            base,
            config,
            routes,
            id: input.get("id").and_then(Value::as_str).map(String::from),
            limit,
        })
    }
}

impl HttpService {
    pub fn router(self) -> Router {
        Router::new().fallback(dispatch).with_state(Arc::new(self))
    }
}

async fn dispatch(State(service): State<Arc<HttpService>>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let method = parts.method.as_str();
    let path = parts.uri.path();
    let body = match to_bytes(body, service.inputs[0].limit).await {
        Ok(bytes) => bytes,
        Err(_) => return error(413, "request entity too large"),
    };
    let content_type = parts
        .headers
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    let body = if body.is_empty() {
        json!({})
    } else if content_type.starts_with("application/json") {
        match serde_json::from_slice::<Value>(&body) {
            Ok(value) if value.is_object() || value.is_array() => value,
            _ => return error(400, "Invalid JSON request body"),
        }
    } else if content_type.starts_with("application/x-www-form-urlencoded") {
        let count = body.split(|byte| *byte == b'&').count();
        if count > 1000 {
            return error(413, "too many parameters");
        }
        match pairs(&body, 32, count.max(100), true) {
            Ok(value) => value,
            Err(()) => return error(400, "The input exceeded the depth"),
        }
    } else {
        json!({})
    };
    for input in &service.inputs {
        let in_base = input.base.is_empty()
            || path.eq_ignore_ascii_case(&input.base)
            || path
                .get(..input.base.len())
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case(&input.base))
                && path.as_bytes().get(input.base.len()) == Some(&b'/');
        if !in_base {
            continue;
        }
        if method == "OPTIONS" && cors_enabled(input) {
            return cors(input, &parts.headers, response(204, Body::empty()), true);
        }
        if method == "POST" && path.eq_ignore_ascii_case(&format!("{}/__ruleloom/run", input.base))
        {
            if let Some(endpoint) = input
                .config
                .get("runnerEndpoint")
                .filter(|value| value.get("enabled") == Some(&Value::Bool(true)))
            {
                let mut result = remote(
                    service.engine.clone(),
                    &service.metadata,
                    endpoint,
                    &parts.headers,
                    body,
                    parts.extensions.get::<MountedAdminSession>().is_some(),
                )
                .await;
                if allows_admin_session(endpoint) {
                    result
                        .headers_mut()
                        .insert("cache-control", HeaderValue::from_static("no-store"));
                }
                return cors(input, &parts.headers, result, false);
            }
        }
        for route in &input.routes {
            if method != route.method && !(method == "HEAD" && route.method == "GET") {
                continue;
            }
            let Some(params) = route.path.parameters(path) else {
                continue;
            };
            let mut state = Object::new();
            if let Some(id) = &input.id {
                state.insert("inputId".into(), json!(id));
            }
            let local_path = path
                .get(input.base.len()..)
                .filter(|path| !path.is_empty())
                .unwrap_or("/");
            state.insert("request".into(), json!({
                "method": method, "path": local_path, "headers": headers_json(&parts.headers),
                "query": pairs(parts.uri.query().unwrap_or("").as_bytes(), 5, 1000, false).unwrap_or_default(), "params": params, "body": body,
            }));
            let mut runtime = Object::new();
            runtime.insert("route".into(), route.definition.clone());
            runtime.insert(
                "requestId".into(),
                json!(request_id(&parts.headers, "x-request-id")),
            );
            if let Some(metadata) = &service.metadata {
                runtime.insert("configMetadata".into(), metadata.clone());
            }
            if let Some(id) = &input.id {
                runtime.insert("inputId".into(), json!(id));
            }

            let result = execute(service.engine.clone(), route.flow.clone(), state, runtime).await;
            let result = match result {
                Ok(result) => route_response(result, route, method == "HEAD"),
                Err(message) => error(500, &message),
            };
            return cors(input, &parts.headers, result, false);
        }
    }
    error(404, &format!("No route configured for {method} {path}"))
}

async fn execute(
    engine: Arc<Engine>,
    flow: String,
    state: Object,
    runtime: Object,
) -> Result<crate::Execution, String> {
    // Let an accepted flow finish if the client disconnects.
    tokio::spawn(async move { engine.execute_async(&flow, state, runtime).await })
        .await
        .map_err(|_| "Flow execution failed.".to_owned())?
}

fn allows_admin_session(endpoint: &Value) -> bool {
    endpoint["allowAdminSession"] == Value::Bool(true)
}

async fn remote(
    engine: Arc<Engine>,
    metadata: &Option<Value>,
    endpoint: &Value,
    headers: &HeaderMap,
    body: Value,
    authenticated_admin: bool,
) -> Response {
    let admin_session = allows_admin_session(endpoint);
    if !(admin_session && authenticated_admin) {
        if let Some(token) = endpoint
            .get("token")
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty())
        {
            let supplied = header(headers, "authorization")
                .and_then(|value| value.strip_prefix("Bearer "))
                .unwrap_or("");
            if !bool::from(supplied.as_bytes().ct_eq(token.as_bytes())) {
                return error(401, "Unauthorized.");
            }
        } else if admin_session {
            return error(401, "Sign in to RuleLoom.");
        }
    }
    let Some(flow) = body
        .get("flow")
        .and_then(Value::as_str)
        .filter(|flow| !flow.is_empty())
    else {
        return error(400, "Runner execution requires a string \"flow\".");
    };
    if endpoint
        .get("allowedFlows")
        .and_then(Value::as_array)
        .is_some_and(|flows| {
            !flows.is_empty() && !flows.iter().any(|value| value.as_str() == Some(flow))
        })
    {
        return error(
            403,
            &format!("Flow \"{flow}\" is not allowed through the runner endpoint."),
        );
    }
    let simulate = truthy(body.get("simulate"));
    if simulate && endpoint.get("allowSimulation") != Some(&Value::Bool(true)) {
        return error(403, "Remote simulation is not enabled.");
    }
    let depth = header(headers, "x-ruleloom-call-depth")
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(1);
    let max_depth = endpoint
        .get("maxCallDepth")
        .and_then(Value::as_u64)
        .unwrap_or(8)
        .max(1);
    if depth > max_depth {
        return error(508, &format!("Runner call depth exceeds {max_depth}."));
    }
    let mut runtime = Object::from_iter([
        (
            "requestId".into(),
            json!(header(headers, "x-ruleloom-request-id")
                .map(String::from)
                .unwrap_or_else(|| request_id(headers, "x-request-id"))),
        ),
        ("simulate".into(), json!(simulate)),
        ("callDepth".into(), json!(depth)),
        ("runnerCall".into(), json!(true)),
    ]);
    if let Some(metadata) = metadata {
        runtime.insert("configMetadata".into(), metadata.clone());
    }
    let state = body
        .get("state")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_else(|| {
            body.get("payload")
                .map(|payload| Object::from_iter([("payload".into(), payload.clone())]))
                .unwrap_or_default()
        });
    let flow = flow.to_owned();
    let trace = body.get("trace") != Some(&Value::Bool(false));
    let max_events = endpoint
        .get("maxTraceEvents")
        .and_then(Value::as_u64)
        .unwrap_or(1000) as usize;
    let response_flow = flow.clone();
    let executed = tokio::spawn(async move {
        if trace {
            engine
                .execute_recorded_async(&flow, state, runtime, max_events)
                .await
        } else {
            (
                engine.execute_async(&flow, state, runtime).await,
                Vec::new(),
            )
        }
    })
    .await;
    match executed {
        Ok((Ok(execution), events)) => {
            let mut result = json!({"flow": response_flow, "state": execution.state});
            if let Some(value) = execution.last_result {
                result["lastResult"] = value;
            }
            if trace {
                result["trace"] = json!(events);
            }
            Json(result).into_response()
        }
        Ok((Err(message), _)) => error(500, &message),
        Err(_) => error(500, "Flow execution failed."),
    }
}

fn route_response(execution: crate::Execution, route: &HttpRoute, head: bool) -> Response {
    let stored = execution
        .state
        .get("response")
        .filter(|value| !value.is_null());
    let fallback = route.definition.get("respondWith");
    let chosen = stored.or(fallback);
    let status = chosen
        .and_then(|value| value.get("status"))
        .and_then(Value::as_u64)
        .unwrap_or(200);
    let Some(status) = u16::try_from(status)
        .ok()
        .filter(|status| (100..=999).contains(status))
    else {
        return error(500, "Invalid response status code");
    };
    let pick = |value: Option<&Value>| {
        value
            .and_then(|value| value.get("body"))
            .filter(|body| !body.is_null())
            .cloned()
    };
    let body = pick(stored)
        .or_else(|| pick(fallback))
        .or(execution.last_result)
        .unwrap_or_else(|| Value::Object(execution.state.clone()));
    let mut result = if status == 204 || status == 304 {
        response(status, Body::empty())
    } else if body.is_object() || body.is_array() || body.is_null() {
        (StatusCode::from_u16(status).unwrap(), Json(body)).into_response()
    } else {
        let mut result = response(status, Body::from(js_string(&body)));
        result.headers_mut().insert(
            "content-type",
            HeaderValue::from_static("text/html; charset=utf-8"),
        );
        result
    };
    if let Some(headers) = chosen
        .and_then(|value| value.get("headers"))
        .and_then(Value::as_object)
    {
        for (name, value) in headers {
            let (Ok(name), Ok(value)) = (
                HeaderName::try_from(name.as_str()),
                HeaderValue::try_from(js_string(value)),
            ) else {
                return error(500, "Invalid response header");
            };
            result.headers_mut().insert(name, value);
        }
    }
    if head {
        *result.body_mut() = Body::empty();
    }
    result
}

fn cors_list<'a>(input: &'a HttpInput, key: &str) -> Option<Vec<&'a str>> {
    match input.config.get(key)? {
        Value::String(value) if !value.is_empty() => Some(
            value
                .split(',')
                .map(str::trim)
                .filter(|item| !item.is_empty())
                .collect(),
        ),
        Value::Array(items) => Some(items.iter().filter_map(Value::as_str).collect()),
        _ => None,
    }
}

fn cors_enabled(input: &HttpInput) -> bool {
    ["corsOrigins", "corsMethods", "corsAllowedHeaders"]
        .into_iter()
        .any(|key| cors_list(input, key).is_some())
}

fn cors(
    input: &HttpInput,
    headers: &HeaderMap,
    mut response: Response,
    preflight: bool,
) -> Response {
    if !cors_enabled(input) {
        return response;
    }
    let list = |key| cors_list(input, key);
    if let Some(origins) = list("corsOrigins").filter(|origins| !origins.contains(&"*")) {
        response
            .headers_mut()
            .insert("vary", HeaderValue::from_static("Origin"));
        if let Some(origin) = header(headers, "origin").filter(|origin| origins.contains(origin)) {
            if let Ok(value) = HeaderValue::from_str(origin) {
                response
                    .headers_mut()
                    .insert("access-control-allow-origin", value);
            }
        }
    } else {
        response
            .headers_mut()
            .insert("access-control-allow-origin", HeaderValue::from_static("*"));
    }
    if preflight {
        response
            .headers_mut()
            .insert("content-length", HeaderValue::from_static("0"));
        let methods = list("corsMethods").map_or_else(
            || "GET,HEAD,PUT,PATCH,POST,DELETE".into(),
            |values| values.join(","),
        );
        if let Ok(value) = HeaderValue::from_str(&methods) {
            response
                .headers_mut()
                .insert("access-control-allow-methods", value);
        }
        let configured = list("corsAllowedHeaders");
        if configured.is_none() {
            response.headers_mut().append(
                "vary",
                HeaderValue::from_static("Access-Control-Request-Headers"),
            );
        }
        let allowed = configured
            .map(|values| values.join(","))
            .or_else(|| header(headers, "access-control-request-headers").map(String::from))
            .filter(|value| !value.is_empty());
        if let Some(allowed) = allowed.and_then(|value| HeaderValue::from_str(&value).ok()) {
            response
                .headers_mut()
                .insert("access-control-allow-headers", allowed);
        }
    }
    response
}

struct RoutePath {
    signature: String,
    pattern: regress::Regex,
    keys: Vec<String>,
}

impl RoutePath {
    fn compile(path: &str) -> Result<Self, String> {
        static TOKEN: LazyLock<regress::Regex> = LazyLock::new(|| {
            regress::Regex::new(r"\\.|([/.])?:(\w+)(\((?:\\.|[^)])*\))?(\*)?(\?)?|[.*]|/\(")
                .expect("valid route token regex")
        });
        let mut pattern = String::from("^");
        let mut signature = String::from("^");
        let mut keys = Vec::new();
        let mut cursor = 0;
        let mut wildcard = 0;
        let path = path.strip_suffix('/').unwrap_or(path);
        for token in TOKEN.find_iter(path) {
            let literal = &path[cursor..token.start()];
            pattern.push_str(literal);
            signature.push_str(&literal.to_lowercase());
            let token_offset = pattern.len();
            let text = &path[token.range()];
            let capture = |index| token.group(index).map(|range| &path[range]);
            if let Some(name) = capture(2) {
                let separator = capture(1).unwrap_or("");
                let default = if separator == "." {
                    "[^/.]+?"
                } else {
                    "[^/]+?"
                };
                let body = capture(3).map_or(default, |body| &body[1..body.len() - 1]);
                pattern.push_str("(?:");
                pattern.push_str(if separator == "." { r"\." } else { separator });
                pattern.push_str(&format!("(?<p{}>{body})", keys.len()));
                keys.push(name.into());
                if capture(4).is_some() {
                    pattern.push_str(&format!("(?<p{}>(?:/.+?)?)", keys.len()));
                    keys.push(wildcard.to_string());
                    wildcard += 1;
                }
                pattern.push(')');
                if capture(5).is_some() {
                    pattern.push('?');
                }
            } else {
                match text {
                    "*" => {
                        pattern.push_str(&format!("(?<p{}>.*)", keys.len()));
                        keys.push(wildcard.to_string());
                        wildcard += 1;
                    }
                    "." => pattern.push_str(r"\."),
                    "/(" => pattern.push_str("/(?:"),
                    _ => pattern.push_str(text),
                }
            }
            signature.push_str(&pattern[token_offset..]);
            cursor = token.end();
        }
        pattern.push_str(&path[cursor..]);
        pattern.push_str("/?$");
        signature.push_str(&path[cursor..].to_lowercase());
        signature.push_str("/?$");
        let pattern = regress::Regex::with_flags(&pattern, "i")
            .map_err(|error| format!("Invalid HTTP route pattern: {error}"))?;
        Ok(Self {
            signature,
            pattern,
            keys,
        })
    }

    fn parameters(&self, path: &str) -> Option<Object> {
        let matched = self.pattern.find(path)?;
        self.keys
            .iter()
            .enumerate()
            .filter_map(|(index, key)| {
                let value = &path[matched.named_group(&format!("p{index}"))?];
                Some(
                    percent_encoding::percent_decode_str(value)
                        .decode_utf8()
                        .ok()
                        .map(|value| (key.clone(), json!(value))),
                )
            })
            .collect()
    }
}

fn response(status: u16, body: Body) -> Response {
    let mut response = Response::new(body);
    *response.status_mut() = StatusCode::from_u16(status).unwrap();
    response
}

fn error(status: u16, message: &str) -> Response {
    (
        StatusCode::from_u16(status).unwrap(),
        Json(json!({"error": {"message": message, "status": status}})),
    )
        .into_response()
}

fn pairs(data: &[u8], depth: usize, array_limit: usize, strict: bool) -> Result<Value, ()> {
    let mut output = Object::new();
    for (key, value) in form_urlencoded::parse(data).take(1000) {
        let new = Value::String(value.into_owned());
        if let Some((base, tail)) = key.split_once('[') {
            if !base.is_empty() {
                if let Some(parts) = form_parts(tail, depth, strict)? {
                    if !["__proto__", "prototype", "constructor"].contains(&base)
                        && !parts
                            .iter()
                            .any(|part| ["__proto__", "prototype", "constructor"].contains(part))
                    {
                        form_insert(
                            output.entry(base).or_insert(Value::Null),
                            &parts,
                            new,
                            array_limit,
                        );
                    }
                    continue;
                }
            }
        }
        if key == "__proto__" {
            continue;
        }
        match output.entry(key.into_owned()).or_insert(Value::Null) {
            current @ Value::Null => *current = new,
            Value::Array(values) => values.push(new),
            current => *current = Value::Array(vec![current.take(), new]),
        }
    }
    for value in output.values_mut() {
        compact_form_arrays(value);
    }
    Ok(Value::Object(output))
}

fn form_parts(mut tail: &str, depth: usize, strict: bool) -> Result<Option<Vec<&str>>, ()> {
    let mut parts = Vec::new();
    loop {
        let Some((part, rest)) = tail.split_once(']') else {
            return Ok(None);
        };
        parts.push(part);
        if rest.is_empty() {
            return Ok(Some(parts));
        }
        if parts.len() >= depth {
            if rest.starts_with('[') && rest.ends_with(']') {
                if strict {
                    return Err(());
                }
                parts.push(rest);
            }
            return Ok(Some(parts));
        }
        let Some(next) = rest.strip_prefix('[') else {
            return Ok(None);
        };
        tail = next;
    }
}

fn form_insert(target: &mut Value, parts: &[&str], value: Value, array_limit: usize) {
    let Some((&part, rest)) = parts.split_first() else {
        match target {
            Value::Null => *target = value,
            Value::Array(current) => current.push(value),
            current => *current = Value::Array(vec![current.take(), value]),
        }
        return;
    };
    let index = part
        .parse::<usize>()
        .ok()
        .filter(|index| *index < array_limit && index.to_string() == part);
    if part.is_empty() || index.is_some() {
        if target.is_null() {
            *target = Value::Array(Vec::new());
        }
        if let Some(array) = target.as_array_mut() {
            let index = index.unwrap_or(array.len());
            if index >= array.len() {
                array.resize(index + 1, Value::Null);
            }
            form_insert(&mut array[index], rest, value, array_limit);
            return;
        }
    }
    if !target.is_object() {
        *target = Value::Object(Object::new());
    }
    form_insert(
        target
            .as_object_mut()
            .unwrap()
            .entry(part)
            .or_insert(Value::Null),
        rest,
        value,
        array_limit,
    );
}

fn compact_form_arrays(value: &mut Value) {
    match value {
        Value::Array(array) => {
            array.retain(|item| !item.is_null());
            for item in array {
                compact_form_arrays(item);
            }
        }
        Value::Object(object) => {
            for item in object.values_mut() {
                compact_form_arrays(item);
            }
        }
        _ => {}
    }
}

fn headers_json(headers: &HeaderMap) -> Value {
    let mut output = Object::new();
    for name in headers.keys() {
        let values: Vec<_> = headers
            .get_all(name)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .collect();
        output.insert(
            name.to_string(),
            json!(values.join(if name == "cookie" { "; " } else { ", " })),
        );
    }
    Value::Object(output)
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

fn request_id(headers: &HeaderMap, name: &str) -> String {
    header(headers, name).map(String::from).unwrap_or_else(|| {
        let millis = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        format!(
            "{millis}-{}",
            REQUEST_SEQUENCE.fetch_add(1, Ordering::Relaxed)
        )
    })
}

pub(crate) fn prefix(value: Option<&str>) -> String {
    let value = value.unwrap_or("").trim().trim_matches('/');
    if value.is_empty() {
        String::new()
    } else {
        format!("/{value}")
    }
}

fn parse_limit(value: &Value) -> Result<usize, String> {
    if let Some(size) = value.as_u64().and_then(|size| usize::try_from(size).ok()) {
        return Ok(size);
    }
    let raw = value
        .as_str()
        .ok_or("Invalid HTTP body limit.")?
        .trim()
        .to_ascii_lowercase();
    for (unit, multiplier) in [
        ("gb", 1 << 30),
        ("mb", 1 << 20),
        ("kb", 1 << 10),
        ("b", 1),
        ("", 1),
    ] {
        if let Some(size) = raw
            .strip_suffix(unit)
            .and_then(|size| size.trim().parse::<f64>().ok())
            .filter(|size| size.is_finite() && *size >= 0.0)
        {
            return Ok((size * f64::from(multiplier)) as usize);
        }
    }
    Err("Invalid HTTP body limit.".into())
}
