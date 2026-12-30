mod ai;
mod database;
pub(crate) mod github;
mod google;
mod http;
pub(crate) mod mqtt;
pub(crate) mod native_release;
mod notify;
mod s3;
mod services;

use crate::{register_core, Registry};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

pub type ModuleRegistration = fn(&Value, &mut Registry) -> Result<(), String>;

pub type PluginRegistration = fn(&mut Registry) -> Result<(), String>;

#[derive(Default)]
pub struct NativePlugins {
    ports: HashMap<String, PluginRegistration>,
    modules: HashMap<(PathBuf, String), ModuleRegistration>,
}

impl NativePlugins {
    pub fn bundled() -> Self {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
        Self {
            modules: HashMap::new(),
            ports: HashMap::from([
                (
                    "rule-loom-plugin-ai".into(),
                    ai::register_ai as PluginRegistration,
                ),
                (
                    "rule-loom-plugin-openai".into(),
                    ai::register_openai as PluginRegistration,
                ),
                (
                    "rule-loom-plugin-google".into(),
                    google::register as PluginRegistration,
                ),
                (
                    "rule-loom-plugin-s3".into(),
                    s3::register as PluginRegistration,
                ),
                (
                    "rule-loom-plugin-mysql".into(),
                    database::register_mysql as PluginRegistration,
                ),
                (
                    "rule-loom-plugin-postgres".into(),
                    database::register_postgres as PluginRegistration,
                ),
                (
                    "rule-loom-plugin-mqtt".into(),
                    mqtt::register as PluginRegistration,
                ),
                (
                    "rule-loom-plugin-websocket".into(),
                    (|registry: &mut Registry| registry.register_input("websocket"))
                        as PluginRegistration,
                ),
                (
                    "rule-loom-plugin-scheduler".into(),
                    (|registry: &mut Registry| registry.register_input("scheduler"))
                        as PluginRegistration,
                ),
                (
                    "rule-loom-plugin-notion".into(),
                    services::register_notion as PluginRegistration,
                ),
                (
                    "rule-loom-plugin-slack".into(),
                    services::register_slack as PluginRegistration,
                ),
                (
                    "rule-loom-plugin-notify".into(),
                    notify::register as PluginRegistration,
                ),
                ("rule-loom-core".into(), register_core as PluginRegistration),
                (
                    "rule-loom-plugin-http".into(),
                    http::register as PluginRegistration,
                ),
            ]),
        }
    }

    pub fn insert(&mut self, name: String, register: PluginRegistration) -> Result<(), String> {
        match self.ports.entry(name) {
            std::collections::hash_map::Entry::Occupied(entry) => Err(format!(
                "Native plugin \"{}\" is already registered.",
                entry.key()
            )),
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(register);
                Ok(())
            }
        }
    }

    pub fn insert_module(
        &mut self,
        path: &Path,
        export: &str,
        register: ModuleRegistration,
    ) -> Result<(), String> {
        let path = module_path(path)?;
        match self.modules.entry((path, export.into())) {
            std::collections::hash_map::Entry::Occupied(_) => {
                Err("Native module export is already registered.".into())
            }
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(register);
                Ok(())
            }
        }
    }

    pub(crate) fn load_module(
        &self,
        path: &Path,
        export: &str,
        config: &Value,
        registry: &mut Registry,
    ) -> Result<(), String> {
        let resolved = module_path(path)?;
        let register = self
            .modules
            .get(&(resolved, export.to_owned()))
            .ok_or_else(|| {
                format!(
                    "Module \"{}\" export \"{export}\" requires a registered native Rust port.",
                    path.display()
                )
            })?;
        let mut updated = registry.clone();
        register(config, &mut updated)?;
        *registry = updated;
        Ok(())
    }

    pub fn load(&self, name: &str, registry: &mut Registry) -> Result<(), String> {
        let register = self
            .ports
            .get(name)
            .ok_or_else(|| format!("Plugin \"{name}\" has no registered native Rust port."))?;
        let mut updated = registry.clone();
        register(&mut updated)?;
        *registry = updated;
        Ok(())
    }
}

fn binary_body(value: Option<&serde_json::Value>) -> Result<Vec<u8>, String> {
    use serde_json::Value;
    match value {
        Some(Value::String(text)) => Ok(text.as_bytes().to_vec()),
        Some(value) => {
            let bytes = value
                .as_array()
                .or_else(|| value.get("data").and_then(Value::as_array))
                .ok_or("Expected text or bytes.")?;
            bytes
                .iter()
                .map(|value| {
                    value
                        .as_u64()
                        .and_then(|value| u8::try_from(value).ok())
                        .ok_or_else(|| "Invalid byte.".into())
                })
                .collect()
        }
        None => Ok(Vec::new()),
    }
}

fn module_path(path: &Path) -> Result<PathBuf, String> {
    let absolute = std::path::absolute(path).map_err(|error| error.to_string())?;
    if let Ok(canonical) = absolute.canonicalize() {
        return Ok(canonical);
    }
    let mut normalized = PathBuf::new();
    for part in absolute.components() {
        if part == std::path::Component::ParentDir {
            normalized.pop();
        } else {
            normalized.push(part.as_os_str());
        }
    }
    Ok(normalized)
}
