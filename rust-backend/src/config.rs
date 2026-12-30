use crate::yaml::{parse_steps, read_yaml, register_yaml_closures};
use crate::{Engine, NativePlugins, Registry};
use serde_json::Value;
use std::collections::HashSet;
use std::path::Path;

/// Load flow definitions and their declarative and bundled native plugins.
pub fn load_flow_config(path: &Path) -> Result<Engine, String> {
    load_flow_config_with_plugins(path, &NativePlugins::bundled())
}

/// Load a flow-only configuration with an application-supplied native catalog.
pub fn load_flow_config_with_plugins(
    path: &Path,
    native: &NativePlugins,
) -> Result<Engine, String> {
    let (engine, document) = load_config(path, native)?;
    if document
        .get("inputs")
        .is_some_and(|value| !value.as_array().is_some_and(Vec::is_empty))
    {
        return Err("This entry point requires a configuration without inputs.".into());
    }
    Ok(engine)
}

pub(crate) fn load_config(path: &Path, native: &NativePlugins) -> Result<(Engine, Value), String> {
    let mut document = read_yaml(path, &format!("Runner config {}", path.display()))?;
    let sources = crate::project::compose(path, &mut document)?;
    let base = path.parent().unwrap_or_else(|| Path::new("."));
    let (engine, document, _) =
        load_release_config(document, base, native, None).map_err(String::from)?;
    if let Some(sources) = sources {
        crate::runner::validate_project_routes(&document, &sources, false)?;
    }
    Ok((engine, document))
}

#[derive(Debug)]
pub(crate) enum ConfigError {
    FlowIssues(Vec<crate::validation::FlowIssue>),
    Other(String),
}

impl From<String> for ConfigError {
    fn from(message: String) -> Self {
        Self::Other(message)
    }
}

impl From<&str> for ConfigError {
    fn from(message: &str) -> Self {
        Self::Other(message.into())
    }
}

impl From<ConfigError> for String {
    fn from(error: ConfigError) -> Self {
        match error {
            ConfigError::FlowIssues(issues) => {
                format!(
                    "Runner configuration validation failed: {}",
                    issues[0].message
                )
            }
            ConfigError::Other(message) => message,
        }
    }
}

pub(crate) fn load_config_detailed(
    path: &Path,
    native: &NativePlugins,
) -> Result<(Engine, Value), ConfigError> {
    let document = read_yaml(path, &format!("Runner config {}", path.display()))?;
    let base = path.parent().unwrap_or_else(|| Path::new("."));
    load_release_config(document, base, native, None)
        .map(|(engine, document, _)| (engine, document))
}

pub(crate) type GitHubPins = std::collections::BTreeMap<usize, crate::plugins::github::GitHubPin>;

pub(crate) fn load_release_config(
    mut document: Value,
    base: &Path,
    native: &NativePlugins,
    pins: Option<&GitHubPins>,
) -> Result<(Engine, Value, GitHubPins), ConfigError> {
    if document.get("files").is_some() || document.get("httpRoutes").is_some() {
        return Err("Multi-file projects must be loaded from disk by a standalone runner.".into());
    }
    let mut engine = Engine::default();
    let mut resolved = GitHubPins::new();
    let secrets = crate::secrets::resolve(document.get("secrets"), base)?;
    let plugins = document.get("plugins").cloned();
    crate::secrets::apply(&mut document, &secrets)?;
    let mut loaded = HashSet::new();
    if let Some(plugins) = plugins {
        for (index, spec) in plugins
            .as_array()
            .ok_or("plugins must be an array when provided")?
            .iter()
            .enumerate()
        {
            let inferred;
            let spec = if let Some(value) = spec.as_str() {
                inferred = if value.starts_with('.')
                    || value.starts_with('/')
                    || value.starts_with("file:")
                {
                    serde_json::json!({"source": "file", "path": value})
                } else {
                    serde_json::json!({"source": "npm", "name": value})
                };
                &inferred
            } else {
                spec
            };
            let source = spec.get("source").and_then(Value::as_str);
            let plugin_path = spec
                .get("path")
                .and_then(Value::as_str)
                .map(|path| path.strip_prefix("file:").unwrap_or(path));
            match (source, plugin_path) {
                (Some("native"), _) => {
                    let name = spec["name"]
                        .as_str()
                        .ok_or("Native input plugin requires a library name.")?;
                    let path = crate::native_input::installed_library(name)?;
                    if loaded.insert(path.clone()) {
                        crate::native_input::register(&path, &mut engine.closures)?;
                    }
                }
                (Some("github-release"), _) => {
                    let path = crate::plugins::native_release::resolve(spec)?;
                    if loaded.insert(path.clone()) {
                        crate::native_input::register(&path, &mut engine.closures)?;
                    }
                }
                (Some("config"), Some(path)) => {
                    let resolved = base
                        .join(path)
                        .canonicalize()
                        .map_err(|error| error.to_string())?;
                    if loaded.insert(resolved.clone()) {
                        load_config_plugin(&resolved, native, &mut engine.closures)?;
                    }
                }
                (Some("file"), Some(path)) => {
                    let resolved = base
                        .join(path)
                        .canonicalize()
                        .or_else(|_| Path::new(path).canonicalize())
                        .map_err(|error| error.to_string())?;
                    let manifest = find_manifest(&resolved).ok_or_else(|| {
                        format!(
                            "Missing ruleloom.manifest.yaml for plugin ({}).",
                            resolved.display()
                        )
                    })?;
                    if loaded.insert(manifest.clone()) {
                        load_native_manifest(&manifest, native, &mut engine.closures)?;
                    }
                }
                (Some("npm" | "store"), _) => {
                    let name = spec
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|name| !name.is_empty())
                        .ok_or("Package plugin requires a name.")?;
                    let safe = name.split('/').all(|part| {
                        !part.is_empty()
                            && part != "."
                            && part != ".."
                            && part
                                .bytes()
                                .all(|byte| byte.is_ascii_alphanumeric() || b"@_.-".contains(&byte))
                    });
                    if !safe {
                        return Err("Invalid plugin package name.".into());
                    }
                    let cwd = std::env::current_dir().map_err(|error| error.to_string())?;
                    let manifest = base
                        .ancestors()
                        .chain(cwd.ancestors())
                        .flat_map(|directory| {
                            [
                                directory
                                    .join("node_modules")
                                    .join(name)
                                    .join("ruleloom.manifest.yaml"),
                                directory
                                    .join("plugins")
                                    .join(name)
                                    .join("ruleloom.manifest.yaml"),
                            ]
                        })
                        .find(|candidate| candidate.is_file())
                        .ok_or_else(|| {
                            format!("Missing ruleloom.manifest.yaml for plugin ({name}).")
                        })?;
                    let manifest = manifest.canonicalize().map_err(|error| error.to_string())?;
                    if loaded.insert(manifest.clone()) {
                        load_native_manifest(&manifest, native, &mut engine.closures)?;
                    }
                }
                (Some("github"), _) => {
                    let pin = match pins {
                        Some(pins) => Some(
                            pins.get(&index)
                                .ok_or("Missing GitHub pin for stored release.")?,
                        ),
                        None => None,
                    };
                    let (checkout, entry, resolved_pin) =
                        crate::plugins::github::resolve_tracked(spec, plugin_path, pin)?;
                    resolved.insert(index, resolved_pin);
                    if entry.is_file() && is_yaml_plugin_entry(&entry) {
                        if loaded.insert(entry.clone()) {
                            load_config_plugin(&entry, native, &mut engine.closures)?;
                        }
                    } else {
                        let manifest = find_manifest(&entry)
                            .and_then(|path| path.canonicalize().ok())
                            .filter(|manifest| manifest.starts_with(&checkout))
                            .ok_or("Missing ruleloom.manifest.yaml for GitHub plugin.")?;
                        if loaded.insert(manifest.clone()) {
                            load_native_manifest(&manifest, native, &mut engine.closures)?;
                        }
                    }
                }
                _ => return Err("Unsupported Rust plugin source.".into()),
            }
        }
    }
    if let Some(closures) = document.get("closures") {
        register_closures(&mut engine.closures, closures, base, native)?;
    }
    let flows = document
        .get("flows")
        .and_then(Value::as_array)
        .filter(|flows| !flows.is_empty())
        .ok_or("A runner config requires flows.")?;
    let mut names = HashSet::new();
    let mut issues = Vec::new();
    for flow in flows {
        let name = flow
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
            .ok_or("Flow definitions require a name.")?;
        let steps = crate::validation::normalize_config_steps(parse_steps(flow.get("steps"))?)?;
        issues.extend(crate::validation::validate_flow(
            &engine.closures,
            name,
            &steps,
        ));
        engine.register_flow(name.into(), steps)?;
        names.insert(name.into());
    }
    if !issues.is_empty() {
        return Err(ConfigError::FlowIssues(issues));
    }
    crate::validation::validate_inputs(&document, &names)
        .map_err(|issue| format!("Runner configuration validation failed: {issue}"))?;
    Ok((engine, document, resolved))
}

fn register_closures(
    registry: &mut Registry,
    closures: &Value,
    base: &Path,
    native: &NativePlugins,
) -> Result<(), String> {
    if closures.is_null() {
        return Ok(());
    }
    for definition in closures
        .as_array()
        .ok_or("Expected an array of closure definitions.")?
    {
        if definition.get("type").and_then(Value::as_str) == Some("module") {
            let path = definition
                .get("module")
                .and_then(Value::as_str)
                .filter(|path| !path.is_empty())
                .ok_or("Module closure requires a path.")?;
            let export = definition
                .get("export")
                .and_then(Value::as_str)
                .unwrap_or("default");
            let empty = serde_json::json!({});
            native.load_module(
                &base.join(path),
                export,
                definition.get("config").unwrap_or(&empty),
                registry,
            )?;
        } else {
            register_yaml_closures(registry, &Value::Array(vec![definition.clone()]))?;
        }
    }
    Ok(())
}

fn find_manifest(path: &Path) -> Option<std::path::PathBuf> {
    path.ancestors()
        .map(|path| path.join("ruleloom.manifest.yaml"))
        .find(|candidate| candidate.is_file())
}

fn load_native_manifest(
    path: &Path,
    native: &NativePlugins,
    registry: &mut Registry,
) -> Result<(), String> {
    let manifest = read_yaml(path, &format!("Plugin manifest {}", path.display()))?;
    let name = manifest
        .get("name")
        .and_then(Value::as_str)
        .ok_or("Plugin manifest requires a name.")?;
    native.load(name, registry)?;
    if let Some(definitions) = manifest.get("closures").and_then(Value::as_array) {
        for closure in definitions {
            if let (Some(name), Some(signature)) = (
                closure.get("name").and_then(Value::as_str),
                closure.get("signature"),
            ) {
                registry.set_signature(name, signature.clone())?;
            }
        }
    }
    Ok(())
}

pub(crate) fn browser_github_closures(spec: &Value) -> Result<Value, String> {
    let entry = spec
        .get("path")
        .and_then(Value::as_str)
        .filter(|path| is_yaml_plugin_entry(Path::new(path)))
        .ok_or("Browser simulation supports GitHub YAML closure files.")?;
    let (_, resolved) = crate::plugins::github::resolve(spec, Some(entry))?;
    if !resolved.is_file() || !is_yaml_plugin_entry(&resolved) {
        return Err("GitHub plugin entry is not a YAML closure file.".into());
    }
    let source = read_yaml(&resolved, "GitHub YAML plugin")?;
    let closures = if source.is_array() {
        source
    } else {
        source.get("closures").cloned().unwrap_or(Value::Null)
    };
    let entries = closures
        .as_array()
        .ok_or("GitHub YAML plugin requires a closure array.")?;
    if entries.iter().any(|entry| {
        !matches!(
            entry.get("type").and_then(Value::as_str),
            Some("flow" | "template")
        )
    }) {
        return Err("Browser simulation supports only flow and template plugin closures.".into());
    }
    Ok(closures)
}

fn is_yaml_plugin_entry(path: &Path) -> bool {
    path.extension()
        .is_some_and(|extension| extension == "yaml" || extension == "yml")
        && path
            .file_name()
            .is_some_and(|name| name != "ruleloom.manifest.yaml")
}

fn load_config_plugin(
    path: &Path,
    native: &NativePlugins,
    registry: &mut Registry,
) -> Result<(), String> {
    let source = read_yaml(path, &format!("Config plugin {}", path.display()))?;
    let closures = if source.is_array() {
        &source
    } else {
        source.get("closures").unwrap_or(&Value::Null)
    };
    register_closures(
        registry,
        closures,
        path.parent().unwrap_or_else(|| Path::new(".")),
        native,
    )
}
