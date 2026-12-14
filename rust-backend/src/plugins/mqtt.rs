use crate::{Closure, Engine, Object, Registry};
use rumqttc::{AsyncClient, Event, MqttOptions, Outgoing, Packet, QoS, SubscribeFilter};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

static CLIENT_ID: AtomicU64 = AtomicU64::new(0);

pub(super) fn register(registry: &mut Registry) -> Result<(), String> {
    registry.register_input("mqtt")?;
    registry.register(Closure {
        name: "mqtt.publish".into(),
        namespace: None,
        aliases: Vec::new(),
        literal_parameters: Vec::new(),
        implicit_fields: Vec::new(),
        capabilities: Some(vec!["message".into(), "network".into()]),
        handler: crate::Handler::sync(|_, _, parameters, _| {
            let empty = Object::new();
            let parameters = parameters.unwrap_or(&empty);
            let options = options(parameters, None)?;
            let topic = string(parameters, "topic")?;
            let payload = string(parameters, "payload")?;
            let qos = qos(parameters.get("qos"))?;
            let retain = parameters.get("retain") == Some(&Value::Bool(true));
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|error| error.to_string())?;
            runtime.block_on(async {
                tokio::time::timeout(
                    Duration::from_secs(30),
                    publish(options, topic, payload, qos, retain),
                )
                .await
                .map_err(|_| "MQTT publish timed out.".to_owned())?
            })?;
            Ok(Some(json!({"published": true, "topic": topic})))
        }),
        simulate: None,
    })
}

async fn publish(
    options: MqttOptions,
    topic: &str,
    payload: &str,
    qos: QoS,
    retain: bool,
) -> Result<(), String> {
    let (client, mut events) = AsyncClient::new(options, 8);
    loop {
        let event = events.poll().await.map_err(|error| error.to_string())?;
        match event {
            Event::Incoming(Packet::ConnAck(_)) => {
                client
                    .publish(topic, qos, retain, payload.as_bytes())
                    .await
                    .map_err(|error| error.to_string())?;
            }
            Event::Outgoing(Outgoing::Publish(_)) if qos == QoS::AtMostOnce => break,
            Event::Incoming(Packet::PubAck(_)) if qos == QoS::AtLeastOnce => break,
            Event::Incoming(Packet::PubComp(_)) if qos == QoS::ExactlyOnce => break,
            _ => {}
        }
    }
    client
        .disconnect()
        .await
        .map_err(|error| error.to_string())?;
    while !matches!(
        events.poll().await.map_err(|error| error.to_string())?,
        Event::Outgoing(Outgoing::Disconnect)
    ) {}
    Ok(())
}

pub(crate) struct MqttInput {
    options: MqttOptions,
    triggers: Vec<Trigger>,
}

struct Trigger {
    topic: String,
    flow: String,
    qos: QoS,
    json: bool,
}

impl MqttInput {
    pub(crate) fn parse(input: &Value) -> Result<Self, String> {
        let config = input
            .get("config")
            .and_then(Value::as_object)
            .ok_or("MQTT input requires a configuration.")?;
        let options = options(config, config.get("options").and_then(Value::as_object))?;
        let triggers = input
            .get("triggers")
            .and_then(Value::as_array)
            .filter(|triggers| !triggers.is_empty())
            .ok_or("MQTT input requires triggers.")?
            .iter()
            .map(|trigger| {
                let trigger = trigger.as_object().ok_or("Invalid MQTT trigger.")?;
                Ok::<_, String>(Trigger {
                    topic: string(trigger, "topic")?.to_owned(),
                    flow: string(trigger, "flow")?.to_owned(),
                    qos: qos(trigger.get("qos"))?,
                    json: trigger.get("json") == Some(&Value::Bool(true)),
                })
            })
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Self { options, triggers })
    }

    pub(crate) async fn run(
        self,
        engine: Arc<Engine>,
        mut stop: tokio::sync::watch::Receiver<bool>,
    ) {
        let (client, mut events) = AsyncClient::new(self.options, 16);
        loop {
            let event = tokio::select! {
                _ = async { let _ = stop.wait_for(|stop| *stop).await; } => {
                    let _ = client.try_disconnect();
                    let _ = tokio::time::timeout(Duration::from_millis(250), events.poll()).await;
                    return;
                },
                event = events.poll() => event,
            };
            match event {
                Ok(Event::Incoming(Packet::ConnAck(_))) => {
                    let filters = self
                        .triggers
                        .iter()
                        .map(|trigger| SubscribeFilter::new(trigger.topic.clone(), trigger.qos));
                    if client.try_subscribe_many(filters).is_err() {
                        return;
                    }
                }
                Ok(Event::Incoming(Packet::Publish(message))) => {
                    let Some(trigger) = self
                        .triggers
                        .iter()
                        .find(|trigger| trigger.topic == message.topic)
                    else {
                        continue;
                    };
                    let text = String::from_utf8_lossy(&message.payload);
                    let payload = if trigger.json {
                        let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
                            continue;
                        };
                        parsed
                    } else {
                        json!(text)
                    };
                    let runtime = Object::from_iter([(
                        "mqtt".into(),
                        json!({"topic": message.topic, "payload": payload}),
                    )]);
                    let _ = engine
                        .execute_async(&trigger.flow, Object::new(), runtime)
                        .await;
                }
                Err(_) => {
                    tokio::select! {
                        _ = stop.wait_for(|stop| *stop) => return,
                        _ = tokio::time::sleep(Duration::from_secs(1)) => {}
                    }
                }
                _ => {}
            }
        }
    }
}

fn options(parameters: &Object, overrides: Option<&Object>) -> Result<MqttOptions, String> {
    let get = |key| {
        overrides
            .and_then(|overrides| overrides.get(key))
            .or_else(|| parameters.get(key))
    };
    let mut url =
        reqwest::Url::parse(string(parameters, "url")?).map_err(|_| "Invalid MQTT broker URL.")?;
    let client_id = get("clientId")
        .and_then(Value::as_str)
        .map(String::from)
        .unwrap_or_else(|| {
            format!(
                "ruleloom-{}-{}",
                std::process::id(),
                CLIENT_ID.fetch_add(1, Ordering::Relaxed)
            )
        });
    let existing_id = url.query_pairs().any(|(key, _)| key == "client_id");
    if !existing_id {
        url.query_pairs_mut().append_pair("client_id", &client_id);
    }
    let mut options =
        MqttOptions::parse_url(url.as_str()).map_err(|_| "Invalid MQTT broker options.")?;
    if existing_id && get("clientId").is_some() {
        options.set_client_id(client_id);
    }
    if let Some(username) = get("username").and_then(Value::as_str) {
        options.set_credentials(
            username,
            get("password").and_then(Value::as_str).unwrap_or(""),
        );
    }
    if let Some(seconds) = get("keepalive").and_then(Value::as_u64) {
        options.set_keep_alive(Duration::from_secs(seconds));
    }
    if let Some(clean) = get("clean").and_then(Value::as_bool) {
        options.set_clean_session(clean);
    }
    Ok(options)
}

fn string<'a>(object: &'a Object, key: &str) -> Result<&'a str, String> {
    object
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("MQTT requires a string \"{key}\"."))
}

fn qos(value: Option<&Value>) -> Result<QoS, String> {
    match value.map(Value::as_u64) {
        None | Some(Some(0)) => Ok(QoS::AtMostOnce),
        Some(Some(1)) => Ok(QoS::AtLeastOnce),
        Some(Some(2)) => Ok(QoS::ExactlyOnce),
        _ => Err("Invalid MQTT QoS.".into()),
    }
}
