use crate::yaml::read_yaml;
use crate::Object;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};

pub(crate) type RouteSources = Vec<Vec<String>>;

pub(crate) fn compose(root: &Path, document: &mut Value) -> Result<Option<RouteSources>, String> {
    compose_with(root, document, |path, file| read_yaml(path, file))
}

pub(crate) fn compose_with(
    root: &Path,
    document: &mut Value,
    read: impl Fn(&Path, &str) -> Result<Value, String>,
) -> Result<Option<RouteSources>, String> {
    let Some(project) = document.as_object_mut() else {
        return Ok(None);
    };
    let Some(files) = project.shift_remove("files") else {
        if project.contains_key("httpRoutes") {
            return Err("httpRoutes requires a multi-file project with a files list.".into());
        }
        return Ok(None);
    };
    let mut documents = Vec::new();
    for (file, path) in project_paths(root, &files)? {
        let fragment = read(&path, &file)?;
        let fragment = fragment
            .as_object()
            .ok_or_else(|| format!("{file}: expected a YAML mapping."))?;
        if let Some(key) = fragment
            .keys()
            .find(|key| !matches!(key.as_str(), "flows" | "closures" | "inputs" | "httpRoutes"))
        {
            return Err(format!(
                "{file}: '{key}' belongs in the project root or is unsupported."
            ));
        }
        documents.push((file, fragment.clone()));
    }

    let label = root
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("project root");
    let mut inputs = take_array(project, "inputs", label)?;
    let listeners: HashMap<String, usize> = inputs
        .iter()
        .enumerate()
        .filter_map(|(index, input)| {
            if input.get("type").and_then(Value::as_str) != Some("http") {
                return None;
            }
            input
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(|id| (id.to_owned(), index))
        })
        .collect();
    let mut sources: RouteSources = inputs
        .iter()
        .map(|input| trigger_sources(input, label))
        .collect();
    let mut flows = take_array(project, "flows", label)?;
    let mut closures = take_array(project, "closures", label)?;
    let root_routes = project.shift_remove("httpRoutes");
    add_routes(root_routes, label, &listeners, &mut inputs, &mut sources)?;
    for (file, mut fragment) in documents {
        flows.extend(take_array(&mut fragment, "flows", &file)?);
        let fragment_closures = take_array(&mut fragment, "closures", &file)?;
        if fragment_closures
            .iter()
            .any(|closure| closure.get("type").and_then(Value::as_str) == Some("module"))
        {
            return Err(format!(
                "{file}: module closures belong in the project root."
            ));
        }
        closures.extend(fragment_closures);
        let local_inputs = take_array(&mut fragment, "inputs", &file)?;
        sources.extend(
            local_inputs
                .iter()
                .map(|input| trigger_sources(input, &file)),
        );
        inputs.extend(local_inputs);
        add_routes(
            fragment.shift_remove("httpRoutes"),
            &file,
            &listeners,
            &mut inputs,
            &mut sources,
        )?;
    }
    project.insert("inputs".into(), Value::Array(inputs));
    project.insert("flows".into(), Value::Array(flows));
    if !closures.is_empty() {
        project.insert("closures".into(), Value::Array(closures));
    }
    Ok(Some(sources))
}

pub(crate) fn project_paths(root: &Path, files: &Value) -> Result<Vec<(String, PathBuf)>, String> {
    let files = files
        .as_array()
        .filter(|files| !files.is_empty() && files.len() <= 128)
        .ok_or("files must list between 1 and 128 project-relative YAML files.")?;
    let root_path = root.canonicalize().map_err(|error| error.to_string())?;
    let base = root_path
        .parent()
        .ok_or("Project file has no parent directory.")?;
    let mut seen = HashSet::from([root_path.clone()]);
    let mut paths = Vec::new();
    for file in files {
        let file = file.as_str().ok_or("Project paths must be strings.")?;
        let relative = Path::new(file);
        if file.is_empty()
            || file.split('/').any(|part| matches!(part, "" | "." | ".."))
            || file.contains(['\\', ':'])
            || !relative
                .components()
                .all(|part| matches!(part, Component::Normal(_)))
            || !matches!(
                relative.extension().and_then(|ext| ext.to_str()),
                Some("yaml" | "yml")
            )
        {
            return Err(format!("Invalid project YAML path: {file}"));
        }
        let path = base
            .join(relative)
            .canonicalize()
            .map_err(|error| format!("{file}: {error}"))?;
        if !path.starts_with(base) {
            return Err(format!(
                "Project file is outside the project folder: {file}"
            ));
        }
        if !seen.insert(path.clone()) {
            return Err(format!("Project file appears more than once: {file}"));
        }
        paths.push((file.to_owned(), path));
    }
    Ok(paths)
}

fn trigger_sources(input: &Value, file: &str) -> Vec<String> {
    vec![
        file.to_owned();
        input
            .get("triggers")
            .and_then(Value::as_array)
            .map_or(0, Vec::len)
    ]
}

fn take_array(document: &mut Object, key: &str, file: &str) -> Result<Vec<Value>, String> {
    match document.shift_remove(key) {
        None => Ok(Vec::new()),
        Some(Value::Array(values)) => Ok(values),
        _ => Err(format!("{file}: {key} must be an array.")),
    }
}

fn add_routes(
    routes: Option<Value>,
    file: &str,
    listeners: &HashMap<String, usize>,
    inputs: &mut [Value],
    sources: &mut RouteSources,
) -> Result<(), String> {
    let Some(routes) = routes else {
        return Ok(());
    };
    let routes = routes
        .as_object()
        .ok_or_else(|| format!("{file}: httpRoutes must map listener IDs to route arrays."))?;
    for (id, routes) in routes {
        let index = *listeners.get(id).ok_or_else(|| {
            format!("{file}: HTTP listener '{id}' is not defined in the project root.")
        })?;
        let routes = routes
            .as_array()
            .ok_or_else(|| format!("{file}: routes for '{id}' must be an array."))?;
        let triggers = inputs[index]
            .as_object_mut()
            .unwrap()
            .entry("triggers")
            .or_insert_with(|| Value::Array(Vec::new()));
        let triggers = triggers
            .as_array_mut()
            .ok_or_else(|| format!("HTTP listener '{id}' triggers must be an array."))?;
        sources[index].extend(routes.iter().map(|_| file.to_owned()));
        triggers.extend(routes.iter().cloned());
    }
    Ok(())
}
