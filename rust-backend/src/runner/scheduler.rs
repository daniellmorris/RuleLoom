use crate::{Engine, Object};
use chrono::{Local, SecondsFormat, Utc};
use cron::Schedule;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

type Observer = Arc<dyn Fn(&str, &str, Option<f64>) + Send + Sync>;

#[derive(Clone, Default)]
pub struct Scheduler {
    states: Arc<Mutex<HashMap<String, JobState>>>,
    observer: Option<Observer>,
}

#[derive(Debug, Clone)]
pub struct JobState {
    pub runs: u64,
    pub last_run: chrono::DateTime<Utc>,
}

pub(super) struct Job {
    name: String,
    flow: String,
    interval: Option<Duration>,
    timeout: Option<Duration>,
    cron: Option<Schedule>,
    state: Object,
    runtime: Object,
}

impl Scheduler {
    pub fn states(&self) -> HashMap<String, JobState> {
        self.states.lock().expect("scheduler state lock").clone()
    }

    pub(crate) fn observe(&mut self, observer: Observer) {
        self.observer = Some(observer);
    }

    pub(super) async fn run(
        &self,
        engine: Arc<Engine>,
        job: Job,
        mut stop: tokio::sync::watch::Receiver<bool>,
    ) {
        let mut next = job
            .timeout
            .or(job.interval)
            .or_else(|| cron_delay(job.cron.as_ref()));
        let mut start = tokio::time::Instant::now();
        while let Some(delay) = next {
            let deadline = start + delay;
            tokio::select! {
                _ = stop.wait_for(|stop| *stop) => return,
                _ = tokio::time::sleep_until(deadline) => {}
            }
            start = tokio::time::Instant::now();
            let now = Utc::now();
            {
                let mut states = self.states.lock().expect("scheduler state lock");
                let state = states.entry(job.name.clone()).or_insert(JobState {
                    runs: 0,
                    last_run: now,
                });
                state.runs += 1;
                state.last_run = now;
            }
            let state = job.state.clone();
            let mut runtime = job.runtime.clone();
            runtime.insert("scheduler".into(), json!({"job": job.name, "triggeredAt": now.to_rfc3339_opts(SecondsFormat::Millis, true)}));
            if let Some(observer) = &self.observer {
                observer(&job.name, "started", None);
            }
            let result = engine.execute_async(&job.flow, state, runtime).await;
            if let Some(observer) = &self.observer {
                let status = if result.is_ok() {
                    "completed"
                } else {
                    "failed"
                };
                observer(&job.name, status, Some(start.elapsed().as_secs_f64()));
            }
            next = job.interval.or_else(|| cron_delay(job.cron.as_ref()));
        }
    }
}

pub(super) fn parse(input: &Value) -> Result<Vec<Job>, String> {
    let mut used = HashSet::new();
    let triggers = input
        .get("triggers")
        .and_then(Value::as_array)
        .filter(|triggers| !triggers.is_empty())
        .ok_or("Scheduler input requires triggers.")?;
    triggers
        .iter()
        .enumerate()
        .filter(|(_, trigger)| trigger.get("enabled") != Some(&Value::Bool(false)))
        .map(|(index, trigger)| {
            let configured = trigger
                .get("name")
                .or_else(|| trigger.get("id"))
                .and_then(Value::as_str);
            let name = configured.map_or_else(|| format!("job-{}", index + 1), String::from);
            if !used.insert(name.clone()) {
                return Err(format!("Duplicate scheduler job \"{name}\"."));
            }
            let interval = trigger.get("interval").map(duration).transpose()?;
            let timeout = match trigger.get("timeout") {
                Some(Value::Bool(value)) => value.then_some(Duration::ZERO),
                Some(value) => Some(duration(value)?),
                None => None,
            };
            let cron = trigger
                .get("cron")
                .and_then(Value::as_str)
                .map(|value| {
                    let expression = if value.split_whitespace().count() == 5 {
                        format!("0 {value}")
                    } else {
                        value.into()
                    };
                    expression
                        .parse::<Schedule>()
                        .map_err(|error| error.to_string())
                })
                .transpose()?;
            if interval.is_none() && timeout.is_none() && cron.is_none() {
                return Err("Scheduler trigger requires interval, cron, or timeout".into());
            }
            Ok(Job {
                name,
                flow: trigger
                    .get("flow")
                    .and_then(Value::as_str)
                    .ok_or("Scheduler trigger requires a flow.")?
                    .into(),
                interval,
                timeout,
                cron,
                state: trigger
                    .get("initialState")
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default(),
                runtime: trigger
                    .get("runtime")
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default(),
            })
        })
        .collect()
}

fn duration(value: &Value) -> Result<Duration, String> {
    if let Some(millis) = value.as_u64() {
        return Ok(Duration::from_millis(millis.max(1)));
    }
    let text = value.as_str().ok_or("Invalid scheduler duration.")?;
    let duration = humantime::parse_duration(text).map_err(|error| error.to_string())?;
    Ok(duration.max(Duration::from_millis(1)))
}

fn cron_delay(schedule: Option<&Schedule>) -> Option<Duration> {
    let now = Local::now();
    schedule?
        .after(&now)
        .next()
        .map(|next| (next - now).to_std().unwrap_or_default())
}
