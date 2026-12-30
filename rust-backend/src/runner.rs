use crate::config::load_config;
use crate::input::CustomInputs;
use crate::plugins::mqtt::MqttInput;
use crate::InputContext;
use crate::{Engine, NativePlugins, Object};
use serde_json::Value;
use std::collections::BTreeMap;
use std::net::{SocketAddr, TcpListener};
use std::path::Path;
use std::sync::Arc;

mod http;
mod scheduler;
mod websocket;
pub(crate) use self::http::prefix as http_prefix;

#[derive(Clone, Copy)]
pub(crate) struct MountedAdminSession;
use self::http::{HttpInput, HttpService};
pub use scheduler::{JobState, Scheduler};

pub struct Runner {
    pub engine: Arc<Engine>,
    listeners: Vec<(TcpListener, HttpService)>,
    jobs: Vec<scheduler::Job>,
    sockets: Vec<websocket::WebSocketInput>,
    mqtt: Vec<MqttInput>,
    pub scheduler: Scheduler,
    pub services: Object,
    custom_inputs: CustomInputs,
    native_inputs_active: tokio::sync::watch::Sender<bool>,
}

impl Runner {
    pub fn bind(path: &Path) -> Result<Self, String> {
        Self::bind_with_plugins(path, &NativePlugins::bundled())
    }

    pub fn bind_with_plugins(path: &Path, native: &NativePlugins) -> Result<Self, String> {
        let (engine, config) = load_config(path, native)?;
        Self::from_config(Arc::new(engine), &config, false)
    }

    pub(crate) fn from_config(
        engine: Arc<Engine>,
        config: &Value,
        mounted: bool,
    ) -> Result<Self, String> {
        let mut groups: BTreeMap<SocketAddr, Vec<HttpInput>> = BTreeMap::new();
        let mut listeners = Vec::new();
        let mut jobs = Vec::new();
        let mut sockets = Vec::new();
        let mut mqtt = Vec::new();
        let mut custom_inputs = CustomInputs::default();
        let (native_inputs_active, activation) = tokio::sync::watch::channel(false);
        let mut services = Object::new();
        let inputs = config.get("inputs").map_or(Ok(&[][..]), |value| {
            value
                .as_array()
                .map(Vec::as_slice)
                .ok_or("inputs must be an array")
        })?;
        let namespace = config.get("namespace").and_then(Value::as_str);
        let metadata = config.get("metadata").cloned();
        for input in inputs {
            match input.get("type").and_then(Value::as_str) {
                Some("http" | "init") if mounted => {}
                Some("http") if engine.closures.has_input("http") => {
                    let input = HttpInput::parse(input, namespace, false)?;
                    if input.address.port() == 0 {
                        listeners.push(bind(
                            &engine,
                            metadata.clone(),
                            input.address,
                            vec![input],
                        )?);
                    } else {
                        groups.entry(input.address).or_default().push(input);
                    }
                }
                Some("init") if engine.closures.has_input("init") => {
                    start_init(&engine, input)?;
                }
                Some("scheduler") if engine.closures.has_input("scheduler") => {
                    jobs.extend(scheduler::parse(input)?);
                }
                Some("websocket") if engine.closures.has_input("websocket") => {
                    sockets.push(websocket::WebSocketInput::parse(input)?);
                }
                Some("mqtt") if engine.closures.has_input("mqtt") => {
                    mqtt.push(MqttInput::parse(input)?);
                }
                Some(kind) => {
                    let context = InputContext {
                        engine: engine.clone(),
                        namespace,
                        metadata: metadata.as_ref(),
                    };
                    let initialized =
                        if let Some(initialize) = engine.closures.native_input_initializer(kind) {
                            initialize(input, context, activation.clone())?
                        } else {
                            let initialize =
                                engine.closures.input_initializer(kind).ok_or_else(|| {
                                    format!("Input plugin \"{kind}\" is unavailable.")
                                })?;
                            initialize(input, context)?
                        };
                    custom_inputs.add(initialized, &mut services);
                }
                None => return Err("Input requires a type.".into()),
            }
        }
        for (address, inputs) in groups {
            listeners.push(bind(&engine, metadata.clone(), address, inputs)?);
        }
        Ok(Self {
            engine,
            listeners,
            jobs,
            sockets,
            mqtt,
            scheduler: Scheduler::default(),
            services,
            custom_inputs,
            native_inputs_active,
        })
    }

    pub(crate) fn start_mounted_init(&self, config: &Value) -> Result<(), String> {
        if let Some(inputs) = config.get("inputs").and_then(Value::as_array) {
            for input in inputs
                .iter()
                .filter(|input| input["type"].as_str() == Some("init"))
            {
                start_init(&self.engine, input)?;
            }
        }
        Ok(())
    }

    pub fn addresses(&self) -> Result<Vec<SocketAddr>, String> {
        self.listeners
            .iter()
            .map(|(listener, _)| listener.local_addr().map_err(|error| error.to_string()))
            .collect()
    }

    pub async fn serve(
        self,
        shutdown: impl std::future::Future<Output = ()>,
    ) -> Result<(), String> {
        let (stop, stop_rx) = tokio::sync::watch::channel(false);
        let mut tasks = tokio::task::JoinSet::new();
        for (listener, service) in self.listeners {
            let listener =
                tokio::net::TcpListener::from_std(listener).map_err(|error| error.to_string())?;
            let mut stop_rx = stop_rx.clone();
            tasks.spawn(async move {
                axum::serve(listener, service.router())
                    .with_graceful_shutdown(async move {
                        let _ = stop_rx.wait_for(|stop| *stop).await;
                    })
                    .await
            });
        }
        let mut job_tasks = tokio::task::JoinSet::new();
        for job in self.jobs {
            let scheduler = self.scheduler.clone();
            let engine = self.engine.clone();
            let stop = stop_rx.clone();
            job_tasks.spawn(async move { scheduler.run(engine, job, stop).await });
        }
        for socket in self.sockets {
            let engine = self.engine.clone();
            let stop = stop_rx.clone();
            job_tasks.spawn(async move { socket.run(engine, stop).await });
        }
        for input in self.mqtt {
            let engine = self.engine.clone();
            let stop = stop_rx.clone();
            job_tasks.spawn(async move { input.run(engine, stop).await });
        }
        // Prepared runner versions can validate and bind without dispatching any events.
        self.native_inputs_active.send_replace(true);
        tokio::pin!(shutdown);
        tokio::select! {
            _ = &mut shutdown => {},
            result = tasks.join_next(), if !tasks.is_empty() => {
                if let Some(result) = result {
                    result.map_err(|error| error.to_string())?.map_err(|error| error.to_string())?;
                }
            }
        }
        let _ = stop.send(true);
        while let Some(result) = tasks.join_next().await {
            result
                .map_err(|error| error.to_string())?
                .map_err(|error| error.to_string())?;
        }
        while let Some(result) = job_tasks.join_next().await {
            result.map_err(|error| error.to_string())?;
        }
        drop(self.custom_inputs);
        Ok(())
    }
}

pub(crate) fn validate_project_routes(
    document: &Value,
    sources: &crate::project::RouteSources,
    mounted: bool,
) -> Result<(), String> {
    let namespace = document.get("namespace").and_then(Value::as_str);
    let mut seen = BTreeMap::new();
    let mut bindings = BTreeMap::new();
    for (index, input) in document["inputs"].as_array().unwrap().iter().enumerate() {
        if input["type"].as_str() != Some("http") {
            continue;
        }
        let parsed = HttpInput::parse(input, namespace, mounted)
            .map_err(|error| format!("HTTP input {}: {error}", input["id"]))?;
        let listener = (
            parsed.address,
            (parsed.address.port() == 0).then_some(index),
        );
        for (route, (method, signature, path)) in parsed.route_signatures().enumerate() {
            let source = &sources[index][route];
            let key = (listener, method.to_owned(), signature.to_owned());
            if let Some(previous) = seen.insert(key, source) {
                return Err(format!(
                    "Duplicate HTTP route {method} {path} on {}: {previous} and {source}.",
                    parsed.address
                ));
            }
        }
        if parsed.address.port() != 0 {
            if let Some(previous) = bindings.insert(parsed.address, &input["id"]) {
                return Err(format!(
                    "HTTP inputs {} and {previous} share {}. Define one listener and attach routes with httpRoutes.",
                    input["id"], parsed.address
                ));
            }
        }
    }
    Ok(())
}

pub(crate) fn mounted_http(
    engine: Arc<Engine>,
    config: &Value,
) -> Result<Option<(String, axum::Router)>, String> {
    let mut inputs = Vec::new();
    let metadata = config.get("metadata").cloned();
    let namespace = config.get("namespace").and_then(Value::as_str);
    if let Some(configured) = config.get("inputs").and_then(Value::as_array) {
        for input in configured {
            match input.get("type").and_then(Value::as_str) {
                Some("http") if engine.closures.has_input("http") => {
                    inputs.push(HttpInput::parse(input, namespace, true)?)
                }
                Some("init") if engine.closures.has_input("init") => {
                    init_triggers(input)?;
                }
                Some("http" | "init") => {
                    return Err("Mounted runner is missing its input plugin.".into())
                }
                Some(_) => {}
                None => return Err("Input requires a type.".into()),
            }
        }
    }
    let base = inputs.first().map(|input| input.base().to_owned());
    Ok(base.map(|base| {
        (
            base,
            HttpService {
                engine,
                inputs,
                metadata,
            }
            .router(),
        )
    }))
}

fn bind(
    engine: &Arc<Engine>,
    metadata: Option<Value>,
    address: SocketAddr,
    inputs: Vec<HttpInput>,
) -> Result<(TcpListener, HttpService), String> {
    let listener =
        TcpListener::bind(address).map_err(|error| format!("HTTP input {address}: {error}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|error| error.to_string())?;
    Ok((
        listener,
        HttpService {
            engine: engine.clone(),
            inputs,
            metadata,
        },
    ))
}

fn start_init(engine: &Engine, input: &Value) -> Result<(), String> {
    for (flow, state, runtime) in init_triggers(input)? {
        engine.execute(flow, state, runtime)?;
    }
    Ok(())
}

fn init_triggers(input: &Value) -> Result<Vec<(&str, Object, Object)>, String> {
    let triggers = input
        .get("triggers")
        .and_then(Value::as_array)
        .filter(|triggers| !triggers.is_empty())
        .ok_or("Init input requires triggers.")?;
    triggers
        .iter()
        .map(|trigger| {
            let flow = trigger
                .get("flow")
                .and_then(Value::as_str)
                .ok_or("Init trigger requires a flow.")?;
            let object = |key| -> Result<Object, String> {
                match trigger.get(key) {
                    None | Some(Value::Null) => Ok(Object::new()),
                    Some(value) => value
                        .as_object()
                        .cloned()
                        .ok_or_else(|| format!("Init trigger {key} must be an object.")),
                }
            };
            Ok((flow, object("initialState")?, object("runtime")?))
        })
        .collect()
}
