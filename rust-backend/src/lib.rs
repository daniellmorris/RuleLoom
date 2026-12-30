mod input;
pub use input::{InitializedInput, InputContext, InputInitializer};

#[cfg(not(target_arch = "wasm32"))]
mod testing;
#[cfg(not(target_arch = "wasm32"))]
pub use testing::run_yaml_tests;

#[cfg(not(target_arch = "wasm32"))]
mod native_input;
#[cfg(not(target_arch = "wasm32"))]
mod orchestrator;
#[cfg(not(target_arch = "wasm32"))]
pub use orchestrator::Orchestrator;

mod validation;

#[cfg(not(target_arch = "wasm32"))]
mod runner;
#[cfg(not(target_arch = "wasm32"))]
pub use runner::{JobState, Runner, Scheduler};

#[cfg(not(target_arch = "wasm32"))]
mod secrets;

#[cfg(not(target_arch = "wasm32"))]
mod plugins;
#[cfg(not(target_arch = "wasm32"))]
pub use plugins::{ModuleRegistration, NativePlugins, PluginRegistration};

#[cfg(not(target_arch = "wasm32"))]
mod config;
#[cfg(not(target_arch = "wasm32"))]
mod project;
#[cfg(not(target_arch = "wasm32"))]
pub use config::{load_flow_config, load_flow_config_with_plugins};

#[cfg(target_arch = "wasm32")]
mod browser;

mod yaml;
pub use yaml::load_yaml_plugin;

mod values;

mod core;
pub use core::register_core;

mod engine;
pub use engine::{Engine, Execution};

use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

pub type Object = Map<String, Value>;
pub type HandlerResult = Result<Option<Value>, String>;
pub type HandlerFuture<'a> =
    std::pin::Pin<Box<dyn std::future::Future<Output = HandlerResult> + Send + 'a>>;
type SyncHandler =
    dyn Fn(&Engine, &mut Object, Option<&Object>, &Object) -> HandlerResult + Send + Sync;
type AsyncHandler = dyn for<'a> Fn(
        engine::Frame<'a>,
        &'a mut Object,
        Option<&'a Object>,
        &'a Object,
    ) -> HandlerFuture<'a>
    + Send
    + Sync;

#[derive(Clone)]
pub enum Handler {
    Sync(Arc<SyncHandler>),
    Async(Arc<AsyncHandler>),
}

impl Handler {
    pub fn sync(
        handler: impl Fn(&Engine, &mut Object, Option<&Object>, &Object) -> HandlerResult
            + Send
            + Sync
            + 'static,
    ) -> Self {
        Self::Sync(Arc::new(handler))
    }

    pub(crate) fn asynchronous(
        handler: impl for<'a> Fn(
                engine::Frame<'a>,
                &'a mut Object,
                Option<&'a Object>,
                &'a Object,
            ) -> HandlerFuture<'a>
            + Send
            + Sync
            + 'static,
    ) -> Self {
        Self::Async(Arc::new(handler))
    }
}

#[derive(Clone)]
pub struct Closure {
    pub name: String,
    pub namespace: Option<String>,
    pub aliases: Vec<String>,
    pub literal_parameters: Vec<String>,
    pub implicit_fields: Vec<String>,
    pub capabilities: Option<Vec<String>>,
    pub handler: Handler,
    pub simulate: Option<Handler>,
}

#[derive(Clone, Default)]
pub struct Registry {
    closures: HashMap<String, Closure>,
    aliases: HashMap<String, String>,
    implicit: Vec<String>,
    signatures: HashMap<String, Value>,
    inputs: HashSet<String>,
    initializers: HashMap<String, InputInitializer>,
    #[cfg(not(target_arch = "wasm32"))]
    native_initializers: HashMap<String, input::NativeInputInitializer>,
}

impl Registry {
    pub fn closure_names(&self) -> Vec<&str> {
        let mut names: Vec<_> = self.closures.keys().map(String::as_str).collect();
        names.sort_unstable();
        names
    }

    pub fn set_signature(&mut self, name: &str, signature: Value) -> Result<(), String> {
        let canonical = self
            .get(name)
            .ok_or_else(|| format!("Closure \"{name}\" is not registered."))?
            .name
            .clone();
        self.signatures.insert(canonical, signature);
        Ok(())
    }

    pub fn signature(&self, name: &str) -> Option<&Value> {
        self.get(name)
            .and_then(|closure| self.signatures.get(&closure.name))
    }

    pub fn input_types(&self) -> Vec<&str> {
        let mut names: Vec<_> = self.inputs.iter().map(String::as_str).collect();
        names.sort_unstable();
        names
    }

    pub fn register_input(&mut self, kind: &str) -> Result<(), String> {
        if self.inputs.insert(kind.into()) {
            Ok(())
        } else {
            Err(format!(
                "Input plugin with type \"{kind}\" already registered"
            ))
        }
    }

    pub fn register_input_initializer(
        &mut self,
        kind: &str,
        initializer: InputInitializer,
    ) -> Result<(), String> {
        self.register_input(kind)?;
        self.initializers.insert(kind.into(), initializer);
        Ok(())
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn register_native_input(
        &mut self,
        kind: &str,
        initializer: input::NativeInputInitializer,
    ) -> Result<(), String> {
        self.register_input(kind)?;
        self.native_initializers.insert(kind.into(), initializer);
        Ok(())
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn input_initializer(&self, kind: &str) -> Option<InputInitializer> {
        self.initializers.get(kind).copied()
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn native_input_initializer(
        &self,
        kind: &str,
    ) -> Option<&input::NativeInputInitializer> {
        self.native_initializers.get(kind)
    }

    pub fn has_input(&self, kind: &str) -> bool {
        self.inputs.contains(kind)
    }

    pub fn register(&mut self, mut closure: Closure) -> Result<(), String> {
        let name = closure.name.trim();
        let namespace = closure.namespace.as_deref().unwrap_or_default().trim();
        let canonical = if namespace.is_empty() || name.starts_with(&format!("{namespace}.")) {
            name.to_owned()
        } else {
            format!("{namespace}.{name}")
        };
        if self.closures.contains_key(&canonical) {
            return Err(format!(
                "Closure named \"{canonical}\" is already registered."
            ));
        }

        let aliases: Vec<_> = std::iter::once(&closure.name)
            .chain(&closure.aliases)
            .filter(|alias| !alias.is_empty() && **alias != canonical)
            .cloned()
            .collect();
        for alias in &aliases {
            if let Some(existing) = self.get(alias) {
                return Err(format!(
                    "Closure alias \"{alias}\" is already registered for \"{}\".",
                    existing.name
                ));
            }
        }

        closure.name = canonical.clone();
        if !closure.implicit_fields.is_empty() {
            self.implicit.push(canonical.clone());
        }
        self.aliases
            .extend(aliases.into_iter().map(|alias| (alias, canonical.clone())));
        self.closures.insert(canonical, closure);
        Ok(())
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn get_mut(&mut self, name: &str) -> Option<&mut Closure> {
        let canonical = self.get(name)?.name.clone();
        self.closures.get_mut(&canonical)
    }

    pub fn get(&self, name: &str) -> Option<&Closure> {
        self.closures.get(name).or_else(|| {
            self.aliases
                .get(name)
                .and_then(|name| self.closures.get(name))
        })
    }

    pub fn implicit(&self, step: &Object) -> Option<&Closure> {
        self.implicit
            .iter()
            .map(|name| &self.closures[name])
            .find(|closure| {
                closure
                    .implicit_fields
                    .iter()
                    .all(|field| step.contains_key(field))
            })
    }
}

impl Closure {
    pub(crate) async fn invoke(
        &self,
        frame: engine::Frame<'_>,
        state: &mut Object,
        parameters: Option<&Object>,
        runtime: &Object,
    ) -> Result<Option<Value>, String> {
        let handler = if runtime.get("simulate") == Some(&Value::Bool(true)) {
            let capabilities: Vec<_> = self
                .capabilities
                .as_ref()
                .map(|list| list.iter().map(String::as_str).collect())
                .unwrap_or_else(|| vec!["process"]);
            if capabilities.iter().any(|capability| *capability != "pure") {
                self.simulate.as_ref().ok_or_else(|| {
                    format!(
                        "Simulation blocked closure \"{}\" because it requires {} and has no simulator.",
                        self.name,
                        capabilities.join(", ")
                    )
                })?
            } else {
                &self.handler
            }
        } else {
            &self.handler
        };
        match handler {
            Handler::Async(handler) => handler(frame, state, parameters, runtime).await,
            Handler::Sync(handler) => {
                #[cfg(not(target_arch = "wasm32"))]
                if runtime.get("simulate") != Some(&Value::Bool(true))
                    && self
                        .capabilities
                        .as_ref()
                        .is_none_or(|caps| caps.iter().any(|cap| cap != "pure"))
                {
                    let handler = handler.clone();
                    let engine = frame.engine().clone();
                    let mut owned_state = std::mem::take(state);
                    let parameters = parameters.cloned();
                    let runtime = runtime.clone();
                    let (updated, result) = tokio::task::spawn_blocking(move || {
                        let result =
                            handler(&engine, &mut owned_state, parameters.as_ref(), &runtime);
                        (owned_state, result)
                    })
                    .await
                    .map_err(|_| "Flow execution failed.".to_owned())?;
                    *state = updated;
                    return result;
                }
                handler(frame.engine(), state, parameters, runtime)
            }
        }
    }
}
