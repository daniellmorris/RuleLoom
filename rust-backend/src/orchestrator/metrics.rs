use std::collections::BTreeMap;
use std::fmt::Write;

const HTTP: [f64; 10] = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.0, 5.0];
const HTTP_LAST: f64 = 10.0;
const SCHEDULER: [f64; 10] = [0.01, 0.05, 0.1, 0.25, 0.5, 1.0, 2.0, 5.0, 10.0, 30.0];
const SCHEDULER_LAST: f64 = 60.0;
const HTTP_NAME: &str = "ruleloom_runner_request_duration_seconds";
const SCHEDULER_DURATION: &str = "ruleloom_scheduler_job_duration_seconds";
const SCHEDULER_COUNTER: &str = "ruleloom_scheduler_job_runs_total";

#[derive(Default)]
pub(super) struct Metrics {
    http: BTreeMap<(String, String, u16), Histogram>,
    jobs: BTreeMap<(String, String, String), (u64, Option<Histogram>)>,
}

#[derive(Default)]
struct Histogram {
    cumulative: [u64; 11],
    count: u64,
    sum: f64,
}

impl Metrics {
    pub fn observe_http(&mut self, runner: String, method: String, status: u16, elapsed: f64) {
        let histogram = self.http.entry((runner, method, status)).or_default();
        histogram.observe(HTTP.into_iter().chain([HTTP_LAST]), elapsed);
    }

    pub fn observe_job(&mut self, runner: &str, job: &str, status: &str, duration: Option<f64>) {
        let (count, histogram) = self
            .jobs
            .entry((runner.into(), job.into(), status.into()))
            .or_default();
        *count += 1;
        if let Some(elapsed) = duration {
            histogram
                .get_or_insert_with(Histogram::default)
                .observe(SCHEDULER.into_iter().chain([SCHEDULER_LAST]), elapsed);
        }
    }

    pub fn render(&self) -> String {
        let mut text = format!("# HELP {SCHEDULER_COUNTER} Total scheduler job runs\n# TYPE {SCHEDULER_COUNTER} counter\n");
        if self.jobs.is_empty() {
            let _ = writeln!(text, "{SCHEDULER_COUNTER} 0");
        }
        for ((runner, job, status), (count, _)) in &self.jobs {
            let labels = job_labels(runner, job, status);
            let _ = writeln!(text, "{SCHEDULER_COUNTER}{{{labels}}} {count}");
        }
        let _ = writeln!(text, "# HELP {SCHEDULER_DURATION} Scheduler job execution duration in seconds\n# TYPE {SCHEDULER_DURATION} histogram");
        if !self.jobs.values().any(|(_, histogram)| histogram.is_some()) {
            histogram(
                &mut text,
                SCHEDULER_DURATION,
                SCHEDULER.into_iter().chain([SCHEDULER_LAST]),
                &Histogram::default(),
                None,
            );
        }
        for ((runner, job, status), (_, metric)) in &self.jobs {
            if let Some(metric) = metric {
                let labels = job_labels(runner, job, status);
                histogram(
                    &mut text,
                    SCHEDULER_DURATION,
                    SCHEDULER.into_iter().chain([SCHEDULER_LAST]),
                    metric,
                    Some(&labels),
                );
            }
        }
        let _ = writeln!(text, "# HELP {HTTP_NAME} Duration of proxied runner HTTP requests in seconds\n# TYPE {HTTP_NAME} histogram");
        if self.http.is_empty() {
            histogram(
                &mut text,
                HTTP_NAME,
                HTTP.into_iter().chain([HTTP_LAST]),
                &Histogram::default(),
                None,
            );
        }
        for ((runner, method, status), metric) in &self.http {
            let runner = escape_label(runner);
            let labels = format!("method=\"{method}\",runner=\"{runner}\",status=\"{status}\"");
            histogram(
                &mut text,
                HTTP_NAME,
                HTTP.into_iter().chain([HTTP_LAST]),
                metric,
                Some(&labels),
            );
        }
        text.pop();
        text
    }
}

impl Histogram {
    fn observe(&mut self, limits: impl Iterator<Item = f64>, elapsed: f64) {
        for (count, limit) in self.cumulative.iter_mut().zip(limits) {
            if elapsed <= limit {
                *count += 1;
            }
        }
        self.count += 1;
        self.sum += elapsed;
    }
}

fn escape_label(value: &str) -> String {
    value
        .replace('\\', r"\\")
        .replace('"', r#"\""#)
        .replace('\n', r"\n")
}

fn job_labels(runner: &str, job: &str, status: &str) -> String {
    format!(
        "runner=\"{}\",job=\"{}\",status=\"{status}\"",
        escape_label(runner),
        escape_label(job)
    )
}

fn histogram(
    output: &mut String,
    name: &str,
    limits: impl Iterator<Item = f64>,
    histogram: &Histogram,
    labels: Option<&str>,
) {
    let suffix = labels.map_or_else(String::new, |labels| format!(",{labels}"));
    for (count, limit) in histogram.cumulative.iter().zip(limits) {
        let _ = writeln!(output, "{name}_bucket{{le=\"{limit}\"{suffix}}} {count}");
    }
    let _ = writeln!(
        output,
        "{name}_bucket{{le=\"+Inf\"{suffix}}} {}",
        histogram.count
    );
    let labels = labels.map_or_else(String::new, |labels| format!("{{{labels}}}"));
    let _ = writeln!(
        output,
        "{name}_sum{labels} {}\n{name}_count{labels} {}",
        histogram.sum, histogram.count
    );
}
