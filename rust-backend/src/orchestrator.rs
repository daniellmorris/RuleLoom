mod admin;
use admin::Admin;

mod assets;
use assets::Assets;

mod metrics;
use metrics::Metrics;

mod releases;
use releases::Release;

mod source_files;
use source_files::SourceFiles;

mod storage;
use storage::Store;

use crate::{
    config::{load_config_detailed, load_release_config, ConfigError},
    runner::{mounted_http, Runner, Scheduler},
    yaml::{parse_document, read_yaml},
    NativePlugins,
};
use axum::body::to_bytes;
use axum::extract::{Request, State};
use axum::http::{HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::{Json, Router};
use chrono::{SecondsFormat, Utc};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use subtle::ConstantTimeEq;
use tower::ServiceExt;

pub struct Orchestrator {
    state: Arc<App>,
}

struct App {
    records: Mutex<Vec<Arc<Record>>>,
    store: Store,
    mutations: Mutex<()>,
    auth: Option<String>,
    admin: Option<Admin>,
    protect_metrics: bool,
    source_directory: Option<PathBuf>,
    metrics: Arc<Mutex<Metrics>>,
    assets: Assets,
    inputs_started: OnceLock<()>,
}

impl App {
    fn start_inputs(&self) {
        if tokio::runtime::Handle::try_current().is_ok() {
            self.inputs_started.get_or_init(|| {
                for record in self.records.lock().unwrap().iter() {
                    record.start_background(&self.metrics);
                }
            });
        }
    }
}

struct Record {
    id: String,
    site: String,
    config: Config,
    document: Value,
    http_base: Option<String>,
    revision: String,
    history: Vec<Release>,
    created_at: String,
    app: Option<Router>,
    scheduler: Scheduler,
    background: Mutex<Background>,
}

struct Background {
    pending: Option<Box<Runner>>,
    stop: Option<tokio::sync::oneshot::Sender<()>>,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl Record {
    fn active_release(&self) -> &Release {
        self.history.last().expect("runner has an active release")
    }

    fn initialize(&self) -> Result<(), String> {
        let background = self.background.lock().unwrap();
        if let Some(runner) = &background.pending {
            runner.start_mounted_init(&self.document)?;
        }
        Ok(())
    }

    fn start_background(&self, metrics: &Arc<Mutex<Metrics>>) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let mut background = self.background.lock().unwrap();
        if let Some(mut runner) = background.pending.take() {
            let id = self.id.clone();
            let metrics = metrics.clone();
            runner
                .scheduler
                .observe(Arc::new(move |job, status, elapsed| {
                    metrics
                        .lock()
                        .unwrap()
                        .observe_job(&id, job, status, elapsed);
                }));
            let (stop, stopped) = tokio::sync::oneshot::channel();
            background.stop = Some(stop);
            background.task = Some(runtime.spawn(async move {
                if let Err(error) = runner
                    .serve(async {
                        let _ = stopped.await;
                    })
                    .await
                {
                    eprintln!("Runner background input failed: {error}");
                }
            }));
        }
    }

    fn stop_background(&self) -> Option<tokio::task::JoinHandle<()>> {
        let mut background = self.background.lock().unwrap();
        background.stop.take();
        background.task.take()
    }
}

enum Config {
    Path(PathBuf),
    Inline {
        content: String,
        file: tempfile::NamedTempFile,
        directory: Option<PathBuf>,
    },
}

impl Config {
    fn path(&self) -> &Path {
        match self {
            Self::Path(path) => path,
            Self::Inline { file, .. } => file.path(),
        }
    }

    fn directory(&self) -> &Path {
        if let Self::Inline {
            directory: Some(directory),
            ..
        } = self
        {
            return directory;
        }
        self.path().parent().unwrap_or_else(|| Path::new("."))
    }

    fn source(&self) -> &str {
        match self {
            Self::Path(_) => "path",
            Self::Inline { .. } => "inline",
        }
    }

    fn content(&self) -> Result<String, String> {
        match self {
            Self::Path(path) => std::fs::read_to_string(path).map_err(|error| error.to_string()),
            Self::Inline { content, .. } => Ok(content.clone()),
        }
    }
}

impl Orchestrator {
    pub fn load(path: &Path) -> Result<Self, String> {
        let config = read_yaml(path, &format!("Orchestrator config {}", path.display()))?;
        let admin = Admin::load()?;
        let base = path.parent().unwrap_or_else(|| Path::new("."));
        let source_directory = config
            .pointer("/sourceFiles/directory")
            .and_then(Value::as_str)
            .map(|directory| {
                base.join(directory)
                    .canonicalize()
                    .map_err(|error| format!("Source directory: {error}"))
            })
            .transpose()?;
        if source_directory.is_some()
            && admin.is_none()
            && !config
                .pointer("/auth/token")
                .and_then(Value::as_str)
                .is_some_and(|token| !token.trim().is_empty())
        {
            return Err("sourceFiles.directory requires admin login or an auth.token.".into());
        }
        let store = Store::configured(&config, base)?;
        let mut restored = Vec::new();
        for stored in store.list()? {
            let mut history = stored.history;
            let snapshot = history.last().filter(|release| release.replayable());
            match prepare_version(
                stored.id,
                stored.config,
                Some(&stored.site),
                Some(stored.created_at),
                snapshot,
            )
            .and_then(|record| {
                record.initialize()?;
                Ok(record)
            }) {
                Ok(mut record) => {
                    if snapshot.is_some() {
                        record.history = std::mem::take(&mut history);
                    } else if !history.is_empty() {
                        history.append(&mut record.history);
                        let start = history.len().saturating_sub(10);
                        record.history = history.split_off(start);
                        store.save(&record)?;
                    }
                    unique(&restored, &record, None)?;
                    restored.push(Arc::new(record));
                }
                Err(error) => eprintln!("Could not restore runner: {}", String::from(error)),
            }
        }
        let state = Arc::new(App {
            records: Mutex::new(restored),
            store,
            mutations: Mutex::new(()),
            auth: config
                .pointer("/auth/token")
                .and_then(Value::as_str)
                .map(String::from),
            source_directory,
            admin,
            protect_metrics: config.pointer("/auth/protectMetrics") != Some(&Value::Bool(false)),
            metrics: Arc::new(Mutex::new(Metrics::default())),
            assets: Assets::discover(path),
            inputs_started: OnceLock::new(),
        });
        if let Some(runners) = config.get("runners").and_then(Value::as_array) {
            let base = path.parent().unwrap_or_else(|| Path::new("."));
            let mut records = state.records.lock().unwrap();
            for runner in runners {
                let path = runner
                    .get("config")
                    .and_then(Value::as_str)
                    .ok_or("Runner requires config.")?;
                let path =
                    std::path::absolute(base.join(path)).map_err(|error| error.to_string())?;
                let id = runner
                    .get("name")
                    .and_then(Value::as_str)
                    .map(String::from)
                    .unwrap_or_else(new_id);
                let site = runner.get("basePath").and_then(Value::as_str);
                if records
                    .iter()
                    .any(|record| record.id == id || record.config.path() == path)
                {
                    continue;
                }
                let record = prepare(id, Config::Path(path), site, None)?;
                unique(&records, &record, None)?;
                record.initialize()?;
                state.store.save(&record)?;
                records.push(Arc::new(record));
            }
        }
        Ok(Self { state })
    }

    pub async fn shutdown(&self) {
        let tasks: Vec<_> = self
            .state
            .records
            .lock()
            .unwrap()
            .iter()
            .filter_map(|record| record.stop_background())
            .collect();
        for task in tasks {
            let _ = task.await;
        }
    }

    pub fn router(&self) -> Router {
        self.state.start_inputs();
        Router::new()
            .fallback(dispatch)
            .with_state(self.state.clone())
    }
}

async fn dispatch(State(state): State<Arc<App>>, request: Request) -> Response {
    if state.inputs_started.get().is_none() {
        state.start_inputs();
    }
    let mut response = dispatch_inner(state, request).await;
    for (header, value) in [
        ("cross-origin-embedder-policy", "require-corp"),
        ("cross-origin-opener-policy", "same-origin"),
        ("cross-origin-resource-policy", "cross-origin"),
    ] {
        response
            .headers_mut()
            .insert(header, HeaderValue::from_static(value));
    }
    response
}

async fn dispatch_inner(state: Arc<App>, mut request: Request) -> Response {
    let path = request.uri().path().to_owned();
    let method = request.method().clone();
    let api = path == "/api" || path.starts_with("/api/");
    if let Some(admin) = &state.admin {
        match (&method, path.as_str()) {
            (&Method::POST, "/api/auth/login") => return admin.login(request).await,
            (&Method::POST, "/api/auth/logout") => return admin::logout(&request),
            (&Method::GET, "/api/auth/session") => {
                let mut response = Json(json!({
                    "admin": true,
                    "signedIn": admin.cookie_authorized(&request)
                }))
                .into_response();
                response
                    .headers_mut()
                    .insert("cache-control", HeaderValue::from_static("no-store"));
                return response;
            }
            _ => {}
        }
    } else if method == Method::GET && path == "/api/auth/session" {
        return Json(json!({"admin": false, "signedIn": false})).into_response();
    }
    if (api || (path == "/metrics" && state.protect_metrics)) && !authorized(&state, &request) {
        return admin::auth_required(state.admin.is_some());
    }
    if method == Method::GET && matches!(path.as_str(), "/api/health" | "/__ruleloom/health") {
        return Json(json!({"status": "ok", "runners": state.records.lock().unwrap().len()}))
            .into_response();
    }
    if method == Method::GET && path == "/api/meta" {
        let mut result = json!({"name": "rule-loom-orchestrator", "version": "0.1.0", "storage": state.store.driver()});
        if let Ok(commit) = std::env::var("RULE_LOOM_COMMIT_SHA") {
            result["commit"] = json!(commit);
        }
        return Json(result).into_response();
    }
    if method == Method::GET && path == "/metrics" {
        return metrics(&state);
    }
    if api {
        let value = if matches!(method, Method::POST | Method::PUT) {
            match to_bytes(request.into_body(), 2 * 1024 * 1024).await {
                Ok(bytes) => match serde_json::from_slice::<Value>(&bytes) {
                    Ok(value) => value,
                    Err(_) => return error(400, "Invalid JSON request body"),
                },
                Err(_) => return error(413, "request entity too large"),
            }
        } else {
            Value::Null
        };
        return tokio::task::spawn_blocking(move || api_request(&state, &method, &path, value))
            .await
            .unwrap_or_else(|_| error(500, "Orchestrator request failed."));
    }

    if let Some(response) = state
        .assets
        .serve(&method, request.uri(), request.headers())
        .await
    {
        return response;
    }

    let record = {
        let records = state.records.lock().unwrap();
        records
            .iter()
            .filter(|record| matches_site(&record.site, &path))
            .max_by_key(|record| record.site.len())
            .cloned()
    };
    let Some(record) = record else {
        return error(404, "Runner not found");
    };
    let Some(app) = &record.app else {
        return error(404, "Runner does not expose HTTP routes.");
    };
    let adjusted = if record.site == "/" || record.http_base.as_deref() == Some(&record.site) {
        path.as_str()
    } else {
        path.strip_prefix(&record.site)
            .filter(|path| !path.is_empty())
            .unwrap_or("/")
    };
    let new_path = match request.uri().query() {
        Some(query) => format!("{adjusted}?{query}"),
        None => adjusted.to_owned(),
    };
    let Ok(uri) = new_path.parse::<Uri>() else {
        return error(400, "Invalid request path.");
    };
    *request.uri_mut() = uri;
    let started = std::time::Instant::now();
    let response = app
        .clone()
        .oneshot(request)
        .await
        .unwrap_or_else(|never| match never {});
    state.metrics.lock().unwrap().observe_http(
        record.id.clone(),
        method.to_string(),
        response.status().as_u16(),
        started.elapsed().as_secs_f64(),
    );
    response
}

fn api_request(state: &App, method: &Method, path: &str, body: Value) -> Response {
    if path == "/api/simulation/github-plugin" && method == Method::POST {
        return match crate::config::browser_github_closures(&body) {
            Ok(closures) => Json(json!({"closures": closures})).into_response(),
            Err(message) => api_error(400, &message),
        };
    }
    if path == "/api/runners" && method == Method::GET {
        let records = state.records.lock().unwrap();
        return Json(Value::Array(
            records
                .iter()
                .map(|record| summary(record, false, state.source_directory.as_deref()))
                .collect(),
        ))
        .into_response();
    }
    if path == "/api/runners/validate" && method == Method::POST {
        return match config_source(&body) {
            Ok(Some(config)) => {
                let result = load_config_detailed(config.path(), &NativePlugins::bundled());
                Json(match result {
                    Ok(_) => json!({"valid": true, "issues": []}),
                    Err(ConfigError::FlowIssues(issues)) => json!({"valid": false, "issues": issues}),
                    Err(ConfigError::Other(message)) => json!({"valid": false, "issues": [{"level": "error", "message": message.strip_prefix("Runner configuration validation failed: ").unwrap_or(&message)}]}),
                }).into_response()
            }
            Ok(None) => api_error(400, "configPath or configContent is required"),
            Err(message) => api_error(400, &message),
        };
    }
    if path == "/api/runners" && method == Method::POST {
        let _guard = state.mutations.lock().unwrap();
        let config = match config_source(&body) {
            Ok(Some(value)) => value,
            Ok(None) => return api_error(400, "configPath or configContent is required"),
            Err(message) => return api_error(400, &message),
        };
        let id = body
            .get("id")
            .and_then(Value::as_str)
            .map(String::from)
            .unwrap_or_else(new_id);
        let site = body.get("basePath").and_then(Value::as_str);
        let record = match prepare(id, config, site, None) {
            Ok(record) => record,
            Err(error) => return runner_config_error(error),
        };
        let mut records = state.records.lock().unwrap();
        if let Err(message) = unique(&records, &record, None) {
            return api_error(409, &message);
        }
        if let Err(message) = record.initialize() {
            return runner_config_error(message.into());
        }
        if let Err(message) = state.store.save(&record) {
            return api_error(500, &message);
        }
        let result = summary(&record, true, state.source_directory.as_deref());
        record.start_background(&state.metrics);
        records.push(Arc::new(record));
        return (StatusCode::CREATED, Json(result)).into_response();
    }
    let Some(path) = path.strip_prefix("/api/runners/") else {
        return api_error(404, "Not Found");
    };
    let (id, action) = path.split_once('/').unwrap_or((path, ""));
    let _guard = state.mutations.lock().unwrap();
    let record = state
        .records
        .lock()
        .unwrap()
        .iter()
        .find(|record| record.id == id)
        .cloned();
    let Some(record) = record else {
        return api_error(404, "Runner not found");
    };
    match (method, action) {
        (&Method::GET, "") => Json(summary(&record, false, state.source_directory.as_deref())).into_response(),
        (&Method::GET, "releases") => {
            Json(json!({"active": record.active_release().id, "releases": record.history.iter().rev().map(Release::summary).collect::<Vec<_>>()})).into_response()
        }
        (&Method::POST, "preview") => {
            let (config, site, snapshot) = match releases::plan(&record, &body) {
                Ok(plan) => plan,
                Err(message) => return api_error(400, &message),
            };
            if let Err(response) = check_source_revision(&state, &config, &body) {
                return response;
            }
            let candidate = match prepare_version(id.to_owned(), config, Some(&site), Some(record.created_at.clone()), snapshot) {
                Ok(candidate) => candidate,
                Err(error) => return runner_config_error(error),
            };
            if let Err(message) = unique(&state.records.lock().unwrap(), &candidate, Some(id)) {
                return api_error(409, &message);
            }
            let active = record.active_release();
            let next = candidate.active_release();
            if !next.replayable() {
                return api_error(400, "The proposed GitHub plugins did not resolve to verified commits.");
            }
            Json(json!({
                "active": active.id, "candidate": next.fingerprint(),
                "before": active.content, "after": next.content,
                "beforeBasePath": active.base_path, "afterBasePath": next.base_path,
                "previousPlugins": active.plugins(), "plugins": next.plugins(),
            })).into_response()
        }
        (&Method::GET, "routes") => Json(json!({"basePath": record.site, "routes": routes(&record.document)})).into_response(),
        (&Method::GET, "health") => {
            let states = scheduler_states(&record);
            Json(json!({"status": "up", "scheduler": {"jobCount": states.len(), "jobs": states}})).into_response()
        }
        (&Method::GET, "jobs") => Json(scheduler_summary(&record)).into_response(),
        (&Method::GET | &Method::PUT, "source-files") => {
            let (Some(directory), Config::Path(path)) = (&state.source_directory, &record.config) else {
                return api_error(404, "Server source files are unavailable for this runner.");
            };
            let source = match SourceFiles::read(path, directory) {
                Ok(source) => source,
                Err(message) => return api_error(400, &message),
            };
            if method == Method::GET {
                return Json(source.response()).into_response();
            }
            if !source.matches(&body) {
                return api_error(409, "Runner YAML changed on disk. Reopen the files before saving.");
            }
            if let Err(message) = source.save(&body) {
                return api_error(400, &message);
            }
            match SourceFiles::read(path, directory) {
                Ok(source) => Json(source.response()).into_response(),
                Err(message) => api_error(500, &message),
            }
        }
        (&Method::GET, "config") => match record.config.content() {
            Ok(content) => {
                let mut config = json!({"id": id, "source": record.config.source(), "config": content, "revision": revision_for(&record.site, &content)});
                if state.source_directory.is_some() {
                    config["liveConfig"] = json!(record.active_release().content);
                }
                Json(config).into_response()
            }
            Err(message) => api_error(500, &message),
        },
        (&Method::DELETE, "") => {
            if let Err(message) = state.store.delete(id) { return api_error(500, &message); }
            drop(record.stop_background());
            state.records.lock().unwrap().retain(|record| record.id != id);
            StatusCode::NO_CONTENT.into_response()
        }
        (&Method::PUT, "") => {
            if let Some(revision) = body.get("revision").and_then(Value::as_str).filter(|revision| !revision.is_empty()) {
                let current = record.config.content().map(|content| revision_for(&record.site, &content));
                if current.as_deref() != Ok(revision) {
                    return api_error(409, &format!("Runner \"{id}\" changed since it was loaded. Refresh it before saving."));
                }
            }
            let expected = body.get("expectedRelease").and_then(Value::as_str);
            let reviewed = body.get("candidate").and_then(Value::as_str);
            if expected.is_some() != reviewed.is_some() || (body.get("rollbackTo").is_some() && reviewed.is_none()) {
                return api_error(400, "Preview this release before applying it.");
            }
            if expected.is_some_and(|expected| expected != record.active_release().id) {
                return api_error(409, "The active release changed. Preview the change again.");
            }
            let (config, site, snapshot) = match releases::plan(&record, &body) {
                Ok(plan) => plan,
                Err(message) => return api_error(400, &message),
            };
            if let Err(response) = check_source_revision(&state, &config, &body) {
                return response;
            }
            let mut replacement = match prepare_version(id.to_owned(), config, Some(&site), Some(record.created_at.clone()), snapshot) {
                Ok(record) => record,
                Err(error) => return runner_config_error(error),
            };
            if reviewed.is_some_and(|reviewed| reviewed != replacement.active_release().fingerprint()) {
                return api_error(409, "The proposed configuration or a GitHub ref changed. Preview the change again.");
            }
            let mut history = record.history.clone();
            let release = replacement.history.pop().expect("prepared runner has a release");
            if history.last().is_none_or(|active| active.fingerprint() != release.fingerprint()) {
                history.push(release);
            }
            if history.len() > 10 {
                history.remove(0);
            }
            replacement.history = history;
            let mut records = state.records.lock().unwrap();
            if let Err(message) = unique(&records, &replacement, Some(id)) { return api_error(409, &message); }
            if let Err(message) = replacement.initialize() {
                return runner_config_error(message.into());
            }
            if let Err(message) = state.store.save(&replacement) { return api_error(500, &message); }
            let result = summary(&replacement, true, state.source_directory.as_deref());
            if let Some(record) = records.iter_mut().find(|record| record.id == id) {
                drop(record.stop_background());
                replacement.start_background(&state.metrics);
                *record = Arc::new(replacement);
            }
            Json(result).into_response()
        }
        _ => api_error(404, "Not Found"),
    }
}

fn check_source_revision(state: &App, config: &Config, body: &Value) -> Result<(), Response> {
    let Some(revision) = body.get("expectedSourceRevision") else {
        return Ok(());
    };
    let (Some(directory), Config::Path(path), Some(revision)) =
        (&state.source_directory, config, revision.as_str())
    else {
        return Err(api_error(
            400,
            "A source revision requires a server YAML path.",
        ));
    };
    let source = SourceFiles::read(path, directory).map_err(|message| api_error(400, &message))?;
    if source.revision() != revision {
        return Err(api_error(
            409,
            "Server files changed on disk. Reopen them before deploying.",
        ));
    }
    Ok(())
}

fn prepare(
    id: String,
    config: Config,
    site: Option<&str>,
    created_at: Option<String>,
) -> Result<Record, ConfigError> {
    prepare_version(id, config, site, created_at, None)
}

fn prepare_version(
    id: String,
    config: Config,
    site: Option<&str>,
    created_at: Option<String>,
    snapshot: Option<&Release>,
) -> Result<Record, ConfigError> {
    let mut content = match snapshot {
        Some(release) => release.content.clone(),
        None => config.content()?,
    };
    let directory = snapshot
        .map(|release| release.directory.clone())
        .unwrap_or_else(|| config.directory().to_path_buf());
    let mut parsed = parse_document(
        &content,
        &format!("Runner config {}", config.path().display()),
    )?;
    let sources = match (&config, snapshot) {
        (Config::Path(path), None) => crate::project::compose(path, &mut parsed)?,
        _ => None,
    };
    if sources.is_some() {
        content = serde_saphyr::to_string(&parsed).map_err(|error| error.to_string())?;
    }
    let (engine, document, pins) = load_release_config(
        parsed,
        &directory,
        &NativePlugins::bundled(),
        snapshot.map(|release| &release.pins),
    )?;
    if let Some(sources) = sources {
        crate::runner::validate_project_routes(&document, &sources)?;
        if document["inputs"].as_array().is_some_and(|inputs| {
            inputs
                .iter()
                .filter(|input| input["type"] == "http")
                .nth(1)
                .is_some()
        }) {
            return Err("A managed project can mount one HTTP listener. Use standalone mode for separate listeners.".into());
        }
    }
    let engine = Arc::new(engine);
    let background = Runner::from_config(engine.clone(), &document, true)?;
    let scheduler = background.scheduler.clone();
    let mounted = mounted_http(engine, &document)?;
    let site = sanitize(site.or_else(|| mounted.as_ref().map(|(base, _)| base.as_str())));
    let revision = revision_for(&site, &content);
    let history = vec![Release {
        id: new_id(),
        applied_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
        base_path: site.clone(),
        content,
        directory,
        pins,
    }];
    Ok(Record {
        id,
        site,
        config,
        document,
        revision,
        history,
        created_at: created_at
            .unwrap_or_else(|| Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)),
        http_base: mounted.as_ref().map(|(base, _)| sanitize(Some(base))),
        app: mounted.map(|(_, app)| app),
        scheduler,
        background: Mutex::new(Background {
            pending: Some(Box::new(background)),
            stop: None,
            task: None,
        }),
    })
}

fn runner_config_error(issue: ConfigError) -> Response {
    match issue {
        ConfigError::FlowIssues(issues) => (
            StatusCode::BAD_REQUEST,
            Json(json!({"message": "Runner configuration validation failed", "errors": issues})),
        )
            .into_response(),
        ConfigError::Other(message) => api_error(400, &message),
    }
}

fn revision_for(site: &str, content: &str) -> String {
    format!(
        "{:x}",
        Sha256::new()
            .chain_update(site)
            .chain_update([0])
            .chain_update(content)
            .finalize()
    )
}

fn config_source(body: &Value) -> Result<Option<Config>, String> {
    if let Some(config) = body
        .get("configContent")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
    {
        return inline_config(config.into()).map(Some);
    }
    body.get("configPath")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(|path| {
            std::path::absolute(path.trim())
                .map(Config::Path)
                .map_err(|error| error.to_string())
        })
        .transpose()
}

fn inline_config(content: String) -> Result<Config, String> {
    inline_config_at(content, None)
}

fn inline_config_at(content: String, directory: Option<PathBuf>) -> Result<Config, String> {
    use std::io::Write;
    let mut file = tempfile::Builder::new()
        .prefix("ruleloom-runner-")
        .suffix(".yaml")
        .tempfile()
        .map_err(|error| error.to_string())?;
    file.write_all(content.as_bytes())
        .map_err(|error| error.to_string())?;
    Ok(Config::Inline {
        content,
        file,
        directory,
    })
}

fn input_triggers<'a>(
    document: &'a Value,
    kind: &'a str,
) -> impl Iterator<Item = (&'a Value, usize, &'a Value)> {
    document
        .get("inputs")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(move |input| input.get("type").and_then(Value::as_str) == Some(kind))
        .flat_map(|input| {
            input
                .get("triggers")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .enumerate()
                .map(move |(index, trigger)| (input, index, trigger))
        })
}

fn routes(document: &Value) -> Value {
    let routes = input_triggers(document, "http")
        .map(|(input, _, route)| {
            let prefix = crate::runner::http_prefix(
                input.pointer("/config/basePath").and_then(Value::as_str),
            );
            let path = route["path"]
                .as_str()
                .unwrap_or_default()
                .trim()
                .trim_start_matches('/');
            let mut result = json!({
                "method": route.get("method").and_then(Value::as_str).unwrap_or("post"),
                "path": format!("{prefix}/{path}"),
                "flow": route.get("flow"),
            });
            if let Some(id) = input.get("id") {
                result["inputId"] = id.clone();
            }
            result
        })
        .collect();
    Value::Array(routes)
}

fn scheduler_states(record: &Record) -> Vec<Value> {
    let mut states: Vec<_> = record.scheduler.states().into_iter().collect();
    states.sort_by_key(|(_, state)| state.last_run);
    states
        .into_iter()
        .map(|(name, state)| {
            json!({
                "name": name,
                "runs": state.runs,
                "lastRun": state.last_run.to_rfc3339_opts(SecondsFormat::Millis, true)
            })
        })
        .collect()
}

fn scheduler_summary(record: &Record) -> Value {
    let jobs: Vec<_> = input_triggers(&record.document, "scheduler").map(|(input, index, trigger)| {
        let name = trigger.get("name").or_else(|| trigger.get("id")).and_then(Value::as_str)
            .map_or_else(|| format!("job-{}", index + 1), str::to_owned);
        let mut job = json!({ "name": name, "flow": trigger["flow"], "enabled": trigger.get("enabled") != Some(&Value::Bool(false)) });
        if let Some(id) = input.get("id") {
            job["inputId"] = id.clone();
        }
        for field in ["interval", "cron", "timeout"] {
            if let Some(value) = trigger.get(field) {
                job[field] = value.clone();
            }
        }
        job
    }).collect();
    json!({"jobs": jobs, "states": scheduler_states(record)})
}

fn summary(record: &Record, with_revision: bool, source_directory: Option<&Path>) -> Value {
    let mut result = json!({
        "id": record.id, "basePath": record.site, "configPath": record.config.path(),
        "configSource": record.config.source(), "createdAt": record.created_at,
        "flows": record.document.get("flows").cloned().unwrap_or_else(|| json!([])),
        "closures": record.document.get("closures").cloned().unwrap_or_else(|| json!([])),
        "routes": routes(&record.document), "scheduler": scheduler_summary(record),
    });
    if let (Some(directory), Config::Path(path)) = (source_directory, &record.config) {
        if path
            .canonicalize()
            .is_ok_and(|path| path.starts_with(directory))
        {
            result["sourceFiles"] = json!(true);
        }
    }
    let has_github_plugins = record
        .document
        .get("plugins")
        .and_then(Value::as_array)
        .is_some_and(|plugins| {
            plugins
                .iter()
                .any(|plugin| plugin.get("source").and_then(Value::as_str) == Some("github"))
        });
    if has_github_plugins {
        result["hasGithubPlugins"] = json!(true);
    }
    if with_revision || has_github_plugins {
        result["revision"] = json!(record.revision);
    }
    result
}

fn unique(
    records: &[Arc<Record>],
    candidate: &Record,
    exclude: Option<&str>,
) -> Result<(), String> {
    for record in records
        .iter()
        .filter(|record| Some(record.id.as_str()) != exclude)
    {
        if record.id == candidate.id {
            return Err(format!(
                "Runner with id \"{}\" already exists.",
                candidate.id
            ));
        }
        if record.site == candidate.site {
            return Err(format!(
                "A runner is already mounted at basePath \"{}\".",
                candidate.site
            ));
        }
    }
    Ok(())
}

fn sanitize(path: Option<&str>) -> String {
    format!("/{}", path.unwrap_or("").trim().trim_matches('/'))
}

fn matches_site(site: &str, path: &str) -> bool {
    site == "/"
        || path == site
        || path
            .strip_prefix(site)
            .is_some_and(|path| path.starts_with('/'))
}

fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn authorized(state: &App, request: &Request) -> bool {
    let token = state.auth.as_deref().filter(|token| !token.is_empty());
    let bearer = request
        .headers()
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "));
    if let Some(admin) = &state.admin {
        if bearer.is_some_and(|value| admin.verifies(value)) || admin.cookie_authorized(request) {
            return true;
        }
    } else if token.is_none() {
        return true;
    }
    token
        .zip(bearer)
        .is_some_and(|(token, supplied)| bool::from(supplied.as_bytes().ct_eq(token.as_bytes())))
}

fn api_error(status: u16, message: &str) -> Response {
    (
        StatusCode::from_u16(status).unwrap(),
        Json(json!({"message": message})),
    )
        .into_response()
}

fn error(status: u16, message: &str) -> Response {
    (
        StatusCode::from_u16(status).unwrap(),
        Json(json!({"error": {"message": message, "status": status}})),
    )
        .into_response()
}

fn metrics(state: &App) -> Response {
    (
        [("content-type", "text/plain; version=0.0.4; charset=utf-8")],
        state.metrics.lock().unwrap().render(),
    )
        .into_response()
}
