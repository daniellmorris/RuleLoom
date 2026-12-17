use crate::{Engine, Object};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, http, Message};

pub(super) struct WebSocketInput {
    url: String,
    headers: http::HeaderMap,
    messages: Vec<Value>,
    triggers: Vec<(String, bool)>,
    reconnect: Option<Duration>,
}

impl WebSocketInput {
    pub(super) fn parse(input: &Value) -> Result<Self, String> {
        let config = input
            .get("config")
            .ok_or("WebSocket input requires configuration.")?;
        let url = config
            .get("url")
            .and_then(Value::as_str)
            .filter(|url| !url.is_empty())
            .ok_or("WebSocket input requires a URL.")?
            .to_owned();
        let parsed = reqwest::Url::parse(&url).map_err(|_| "Invalid WebSocket URL.")?;
        if !matches!(parsed.scheme(), "ws" | "wss") {
            return Err("Invalid WebSocket URL protocol.".into());
        }
        let mut headers = http::HeaderMap::new();
        if let Some(configured) = config.get("headers").and_then(Value::as_object) {
            for (key, value) in configured {
                let value = value.as_str().ok_or("WebSocket headers must be strings.")?;
                headers.insert(
                    http::HeaderName::try_from(key.as_str()).map_err(|error| error.to_string())?,
                    http::HeaderValue::from_str(value).map_err(|error| error.to_string())?,
                );
            }
        }
        if let Some(protocols) = config.get("protocols") {
            let protocols = match protocols {
                Value::String(protocol) => protocol.clone(),
                Value::Array(list) => list
                    .iter()
                    .map(|protocol| protocol.as_str().ok_or("Invalid WebSocket subprotocol."))
                    .collect::<Result<Vec<_>, _>>()?
                    .join(", "),
                _ => return Err("Invalid WebSocket protocols.".into()),
            };
            headers.insert(
                "sec-websocket-protocol",
                http::HeaderValue::from_str(&protocols).map_err(|error| error.to_string())?,
            );
        }
        let triggers = input
            .get("triggers")
            .and_then(Value::as_array)
            .filter(|list| !list.is_empty())
            .ok_or("WebSocket input requires triggers.")?
            .iter()
            .map(|trigger| {
                let flow = trigger
                    .get("flow")
                    .and_then(Value::as_str)
                    .filter(|flow| !flow.is_empty())
                    .ok_or("WebSocket trigger requires a flow.")?;
                Ok::<_, &str>((
                    flow.to_owned(),
                    trigger.get("json") == Some(&Value::Bool(true)),
                ))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let reconnect = (config.get("reconnect") != Some(&Value::Bool(false))).then(|| {
            Duration::from_millis(
                config
                    .get("reconnectIntervalMs")
                    .and_then(Value::as_u64)
                    .unwrap_or(5000)
                    .max(1),
            )
        });
        let messages = config
            .get("connectMessages")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Ok(Self {
            url,
            headers,
            messages,
            triggers,
            reconnect,
        })
    }

    pub(super) async fn run(
        self,
        engine: Arc<Engine>,
        mut stop: tokio::sync::watch::Receiver<bool>,
    ) {
        loop {
            let _ = self.session(&engine, &mut stop).await;
            let Some(delay) = self.reconnect else {
                return;
            };
            if *stop.borrow() {
                return;
            }
            tokio::select! {
                _ = async { let _ = stop.wait_for(|stop| *stop).await; } => return,
                _ = tokio::time::sleep(delay) => {},
            }
        }
    }

    async fn session(
        &self,
        engine: &Arc<Engine>,
        stop: &mut tokio::sync::watch::Receiver<bool>,
    ) -> Result<(), String> {
        let mut request = self
            .url
            .as_str()
            .into_client_request()
            .map_err(|error| error.to_string())?;
        for (name, value) in &self.headers {
            request.headers_mut().insert(name, value.clone());
        }
        let (mut socket, _) = tokio::select! {
            _ = async { let _ = stop.wait_for(|stop| *stop).await; } => return Ok(()),
            result = tokio_tungstenite::connect_async(request) => result.map_err(|error| error.to_string())?,
        };
        for message in &self.messages {
            let text = message
                .as_str()
                .map_or_else(|| message.to_string(), String::from);
            tokio::select! {
                _ = async { let _ = stop.wait_for(|stop| *stop).await; } => return Ok(()),
                result = socket.send(Message::text(text)) => result.map_err(|error| error.to_string())?,
            }
        }
        loop {
            let message = tokio::select! {
                _ = async { let _ = stop.wait_for(|stop| *stop).await; } => {
                    let _ = tokio::time::timeout(Duration::from_millis(250), socket.close(None)).await;
                    return Ok(());
                },
                message = socket.next() => message,
            };
            let text = match message {
                Some(Ok(Message::Text(text))) => text.to_string(),
                Some(Ok(Message::Binary(bytes))) => String::from_utf8_lossy(&bytes).into_owned(),
                Some(Ok(Message::Close(_))) | None => return Ok(()),
                Some(Err(error)) => return Err(error.to_string()),
                _ => continue,
            };
            let parsed = self
                .triggers
                .iter()
                .any(|(_, parse)| *parse)
                .then(|| serde_json::from_str::<Value>(&text).ok())
                .flatten();
            for (flow, wants_json) in &self.triggers {
                let mut websocket = json!({"message": text, "raw": text});
                if let Some(parsed) = parsed.as_ref().filter(|_| *wants_json) {
                    websocket["json"] = parsed.clone();
                    if !parsed.is_null() {
                        websocket["message"] = parsed.clone();
                    }
                }
                let state = Object::from_iter([("websocket".into(), websocket)]);
                let runtime = Object::from_iter([("websocket".into(), json!({"url": self.url}))]);
                let _ = engine.execute_async(flow, state, runtime).await;
            }
        }
    }
}
