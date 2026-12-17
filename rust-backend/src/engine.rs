use crate::values::{assert_safe, merge_objects, resolve, safe_path, set_path, truthy};
use crate::{Closure, Object, Registry};
use serde_json::{json, Value};
use std::collections::HashMap;

use std::sync::{Arc, Mutex};
use web_time::{Instant, SystemTime, UNIX_EPOCH};

#[derive(Clone, Copy)]
pub struct Frame<'a> {
    engine: &'a Engine,
    depth: u32,
}

impl<'a> Frame<'a> {
    pub(crate) fn engine(self) -> &'a Engine {
        self.engine
    }

    fn nest(self) -> Result<Self, String> {
        if self.depth >= 128 {
            return Err("Flow execution exceeds the maximum nesting depth.".into());
        }
        Ok(Self {
            depth: self.depth + 1,
            ..self
        })
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn wait<F>(future: F) -> F::Output
where
    F: std::future::Future + Send,
    F::Output: Send,
{
    use std::sync::OnceLock;
    static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    let runtime = RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .expect("initialize RuleLoom execution runtime")
    });
    if tokio::runtime::Handle::try_current().is_ok() {
        // Synchronous callers may already be inside a Tokio runtime.
        std::thread::scope(|scope| {
            scope
                .spawn(move || runtime.block_on(future))
                .join()
                .expect("flow execution thread")
        })
    } else {
        runtime.block_on(future)
    }
}

#[cfg(target_arch = "wasm32")]
fn wait<F: std::future::Future>(future: F) -> F::Output {
    use std::task::{Context, Poll, Waker};
    match std::pin::pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(output) => output,
        Poll::Pending => unreachable!("browser closures complete synchronously"),
    }
}

#[derive(Clone)]
struct Recording {
    events: Arc<Mutex<Vec<Value>>>,
    limit: usize,
}

#[derive(Clone, Default)]
pub struct Engine {
    pub closures: Registry,
    flows: HashMap<String, Vec<Object>>,
    recording: Option<Recording>,
}

pub struct Execution {
    pub state: Object,
    pub last_result: Option<Value>,
}

impl Engine {
    pub fn register_flow(&mut self, name: String, steps: Vec<Object>) -> Result<(), String> {
        if self.flows.contains_key(&name) {
            return Err(format!("Flow named \"{name}\" is already registered."));
        }
        self.flows.insert(name, steps);
        Ok(())
    }

    pub fn execute(&self, flow: &str, state: Object, runtime: Object) -> Result<Execution, String> {
        wait(self.execute_async(flow, state, runtime))
    }

    pub async fn execute_async(
        &self,
        flow: &str,
        mut state: Object,
        mut runtime: Object,
    ) -> Result<Execution, String> {
        let steps = self
            .flows
            .get(flow)
            .ok_or_else(|| format!("Flow \"{flow}\" is not registered."))?;
        runtime.insert("flow".into(), Value::String(flow.into()));
        let frame = Frame {
            engine: self,
            depth: 0,
        };
        let execution = frame.run_steps(steps, &mut state, &runtime, None);
        #[cfg(not(target_arch = "wasm32"))]
        let last_result =
            futures_util::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(execution))
                .await
                .map_err(|_| "Flow execution failed.".to_owned())??;
        #[cfg(target_arch = "wasm32")]
        let last_result = execution.await?;
        Ok(Execution { state, last_result })
    }

    pub fn execute_recorded(
        &self,
        flow: &str,
        state: Object,
        runtime: Object,
        limit: usize,
    ) -> (Result<Execution, String>, Vec<Value>) {
        wait(self.execute_recorded_async(flow, state, runtime, limit))
    }

    pub async fn execute_recorded_async(
        &self,
        flow: &str,
        state: Object,
        runtime: Object,
        limit: usize,
    ) -> (Result<Execution, String>, Vec<Value>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let mut engine = self.clone();
        engine.recording = Some(Recording {
            events: events.clone(),
            limit,
        });
        let result = engine.execute_async(flow, state, runtime).await;
        let events = std::mem::take(&mut *events.lock().expect("recorder lock"));
        (result, events)
    }

    pub fn simulate(
        &self,
        flow: &str,
        state: Object,
        mut runtime: Object,
    ) -> Result<Execution, String> {
        runtime.insert("simulate".into(), Value::Bool(true));
        self.execute(flow, state, runtime)
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn active_step(&self, closure: &str) -> Option<Value> {
        let events = self
            .recording
            .as_ref()?
            .events
            .lock()
            .expect("recorder lock");
        let mut pending = 0_usize;
        for event in events
            .iter()
            .rev()
            .filter(|event| event.get("closure").and_then(Value::as_str) == Some(closure))
        {
            match event.get("kind").and_then(Value::as_str) {
                Some("exit" | "error") => pending += 1,
                Some("enter") if pending == 0 => return event.get("step").cloned(),
                Some("enter") => pending -= 1,
                _ => {}
            }
        }
        None
    }

    fn record(&self, mut event: Value) {
        if let Some(recording) = &self.recording {
            let mut events = recording.events.lock().expect("recorder lock");
            if events.len() < recording.limit {
                event["timestamp"] = json!(SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as u64);
                events.push(event);
            }
        }
    }
}

impl Frame<'_> {
    pub(crate) fn run_steps<'a>(
        self,
        steps: &'a [Object],
        state: &'a mut Object,
        runtime: &'a Object,
        inherited: Option<&'a Object>,
    ) -> crate::HandlerFuture<'a>
    where
        Self: 'a,
    {
        Box::pin(self.run_steps_inner(steps, state, runtime, inherited))
    }

    async fn run_steps_inner(
        self,
        steps: &[Object],
        state: &mut Object,
        runtime: &Object,
        inherited: Option<&Object>,
    ) -> Result<Option<Value>, String> {
        let frame = self.nest()?;
        let mut result = None;
        for step in steps {
            if !frame
                .should_execute(step.get("when"), state, runtime)
                .await?
            {
                continue;
            }
            let explicit = step.get("parameters").and_then(Value::as_object);
            let (closure, name, parameters) =
                if let Some(implicit) = self.engine.closures.implicit(step) {
                    (
                        implicit,
                        implicit.name.as_str(),
                        crate::validation::implicit_parameters(step),
                    )
                } else {
                    let name = step.get("closure").and_then(Value::as_str).ok_or(
                        "Flow step is missing \"closure\" and no implicit closure matched.",
                    )?;
                    if name.is_empty() {
                        return Err("invokeStep requires a closure name.".into());
                    }
                    let closure = self
                        .engine
                        .closures
                        .get(name)
                        .ok_or_else(|| format!("Closure \"{name}\" is not registered."))?;
                    (closure, name, explicit.cloned().unwrap_or_default())
                };
            let mut inherited = inherited.cloned().unwrap_or_default();
            inherited.extend(parameters);
            let parameters = frame.prepare(closure, inherited, state, runtime).await?;
            let level = runtime
                .get("recordLevel")
                .and_then(Value::as_str)
                .unwrap_or("full");
            let timer = Instant::now();
            let event = self.engine.recording.as_ref().filter(|_| level != "none").map(|_| {
                let mut event = json!({
                    "step": step.get("$meta").and_then(|value| value.get("id")).filter(|value| !value.is_null()).cloned().unwrap_or_else(|| json!(name)),
                    "closure": name,
                });
                if let Some(flow) = runtime.get("flow") { event["flow"] = flow.clone(); }
                event
            });
            if let Some(event) = &event {
                let mut enter = event.clone();
                enter["kind"] = json!("enter");
                if !matches!(level, "timing" | "references") {
                    if let Some(parameters) = &parameters {
                        enter["params"] = json!(parameters);
                    }
                }
                if matches!(level, "full" | "state") {
                    enter["stateBefore"] = json!(state);
                }
                #[cfg(target_arch = "wasm32")]
                if level == "references"
                    && self.engine.recording.as_ref().is_some_and(|recording| {
                        recording.events.lock().expect("recorder lock").len() < recording.limit
                    })
                {
                    enter["stateReferences"] = json!(crate::browser::state_references(state));
                }
                self.engine.record(enter);
            }
            result = match closure
                .invoke(frame, state, parameters.as_ref(), runtime)
                .await
            {
                Ok(result) => result,
                Err(error) => {
                    if let Some(mut event) = event {
                        event["kind"] = json!("error");
                        event["durationMs"] = json!(timer.elapsed().as_millis() as u64);
                        event["error"] = json!(error);
                        self.engine.record(event);
                    }
                    return Err(error);
                }
            };
            if let Some(path) = step
                .get("assign")
                .and_then(Value::as_str)
                .filter(|path| !path.is_empty())
            {
                safe_path(path, "Step assign path")?;
                set_path(state, path, result.clone())?;
            } else if truthy(step.get("mergeResult")) {
                if let Some(Value::Object(output)) = &result {
                    assert_safe(result.as_ref().unwrap(), "Step merge result", 0)?;
                    merge_objects(state, output.clone());
                }
            }
            if let Some(mut event) = event {
                event["kind"] = json!("exit");
                event["durationMs"] = json!(timer.elapsed().as_millis() as u64);
                if !matches!(level, "timing" | "references") {
                    if let Some(result) = &result {
                        event["output"] = result.clone();
                    }
                }
                if matches!(level, "full" | "state") {
                    event["stateAfter"] = json!(state);
                }
                self.engine.record(event);
            }
        }
        Ok(result)
    }

    async fn should_execute(
        self,
        when: Option<&Value>,
        state: &mut Object,
        runtime: &Object,
    ) -> Result<bool, String> {
        let Some(when) = when.filter(|value| truthy(Some(value))) else {
            return Ok(true);
        };
        let list = when
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or(std::slice::from_ref(when));
        for condition in list {
            let name = condition
                .get("closure")
                .and_then(Value::as_str)
                .unwrap_or("undefined");
            let closure = self
                .engine
                .closures
                .get(name)
                .ok_or_else(|| format!("Condition closure \"{name}\" is not registered."))?;
            let parameters = condition
                .get("parameters")
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            let result = self.invoke(closure, parameters, state, runtime).await?;
            if truthy(result.as_ref()) == truthy(condition.get("negate")) {
                return Ok(false);
            }
        }
        Ok(true)
    }

    async fn invoke(
        self,
        closure: &Closure,
        parameters: Object,
        state: &mut Object,
        runtime: &Object,
    ) -> Result<Option<Value>, String> {
        let frame = self.nest()?;
        let parameters = frame.prepare(closure, parameters, state, runtime).await?;
        closure
            .invoke(frame, state, parameters.as_ref(), runtime)
            .await
    }

    async fn prepare(
        self,
        closure: &Closure,
        mut parameters: Object,
        state: &mut Object,
        runtime: &Object,
    ) -> Result<Option<Object>, String> {
        let mut reserved = Object::new();
        for key in &closure.literal_parameters {
            if let Some(value) = parameters.shift_remove(key) {
                reserved.insert(key.clone(), value);
            }
        }
        let source = Value::Object(parameters);
        assert_safe(&source, "Template value", 0)?;
        let context = source.as_object().unwrap();
        let mut prepared = match resolve(&source, state, runtime, context)? {
            Some(Value::Object(object)) => object,
            _ => unreachable!(),
        };
        prepared.extend(reserved);
        let prepared = self
            .resolve_calls(
                Value::Object(prepared),
                state,
                runtime,
                &closure.literal_parameters,
            )
            .await?;
        Ok(match prepared {
            Some(Value::Object(object)) if !object.is_empty() => Some(object),
            _ => None,
        })
    }

    fn resolve_calls<'a>(
        self,
        value: Value,
        state: &'a mut Object,
        runtime: &'a Object,
        literal: &'a [String],
    ) -> crate::HandlerFuture<'a>
    where
        Self: 'a,
    {
        Box::pin(async move {
            match value {
                Value::Object(mut object) if object.len() == 1 && object.contains_key("$call") => {
                    let call = object.shift_remove("$call").unwrap();
                    if !truthy(Some(&call)) {
                        return Ok(None);
                    }
                    if let Value::Array(calls) = call {
                        let mut results = Vec::with_capacity(calls.len());
                        for call in calls {
                            results.push(
                                self.call(&call, state, runtime)
                                    .await?
                                    .unwrap_or(Value::Null),
                            );
                        }
                        return Ok(Some(Value::Array(results)));
                    }
                    self.call(&call, state, runtime).await
                }
                Value::Object(object) => {
                    let mut output = Object::new();
                    for (key, value) in object {
                        if literal.contains(&key) {
                            output.insert(key, value);
                        } else if let Some(value) =
                            self.resolve_calls(value, state, runtime, literal).await?
                        {
                            output.insert(key, value);
                        }
                    }
                    Ok(Some(Value::Object(output)))
                }
                Value::Array(array) => {
                    let mut output = Vec::with_capacity(array.len());
                    for value in array {
                        output.push(
                            self.resolve_calls(value, state, runtime, literal)
                                .await?
                                .unwrap_or(Value::Null),
                        );
                    }
                    Ok(Some(Value::Array(output)))
                }
                value => Ok(Some(value)),
            }
        })
    }

    async fn call(
        self,
        call: &Value,
        state: &mut Object,
        runtime: &Object,
    ) -> Result<Option<Value>, String> {
        if let Some(steps) = call.get("steps").filter(|value| truthy(Some(value))) {
            let steps = steps.as_array().ok_or("$call steps must be an array.")?;
            let steps = steps
                .iter()
                .map(|step| step.as_object().cloned().ok_or("Invalid inline step."))
                .collect::<Result<Vec<_>, _>>()?;
            return self.run_steps(&steps, state, runtime, None).await;
        }
        let name = call
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
            .ok_or("$call requires either a name or steps array.")?;
        let closure = self
            .engine
            .closures
            .get(name)
            .ok_or_else(|| format!("Referenced closure \"{name}\" is not registered."))?;
        let parameters = call
            .get("parameters")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        self.invoke(closure, parameters, state, runtime).await
    }
}
