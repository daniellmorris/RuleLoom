use super::CoreHandler;
use crate::values::{js_string, number};
use chrono::{DateTime, Datelike, Local, Months, NaiveDate, NaiveDateTime, SecondsFormat, Utc};
use chrono_tz::Tz;
use serde_json::{json, Value};

pub(super) const HANDLERS: &[(&str, CoreHandler)] = &[
    ("date-add", |_, _, params, _| {
        let date = required_date(params.get("date"))?;
        let amount = params
            .get("amount")
            .filter(|value| !value.is_null())
            .map_or(0.0, |value| number(Some(value)));
        if !amount.is_finite() {
            return Err("core.date-add requires a finite numeric \"amount\".".into());
        }
        let unit = params
            .get("unit")
            .filter(|value| !value.is_null())
            .map_or_else(|| "millisecond".into(), js_string);
        let lower = unit.to_lowercase();
        let singular = lower.strip_suffix('s').unwrap_or(&lower);
        let updated = match singular {
            "month" | "year" => {
                let months = amount * if singular == "year" { 12.0 } else { 1.0 };
                let months = (months + f64::from(date.month0())).trunc() - f64::from(date.month0());
                if months >= 0.0 {
                    date.checked_add_months(Months::new(months as u32))
                } else {
                    date.checked_sub_months(Months::new(-months as u32))
                }
            }
            unit => {
                let scale = match unit {
                    "millisecond" => 1.0,
                    "second" => 1_000.0,
                    "minute" => 60_000.0,
                    "hour" => 3_600_000.0,
                    "day" => 86_400_000.0,
                    "week" => 604_800_000.0,
                    _ => {
                        return Err(format!(
                            "Unsupported date unit \"{}\"",
                            params
                                .get("unit")
                                .map_or_else(|| "undefined".into(), js_string)
                        ) + ".")
                    }
                };
                from_millis(date.timestamp_millis() as f64 + amount * scale)
            }
        }
        .ok_or("Invalid time value")?;
        let output = match params.get("output").and_then(Value::as_str) {
            Some("timestamp" | "epochMs") => json!(updated.timestamp_millis()),
            Some("date") => json!(iso(updated).chars().take(10).collect::<String>()),
            _ => json!(iso(updated)),
        };
        Ok(Some(output))
    }),
    ("date-parse", |_, _, params, _| {
        Ok(Some(match parse(params.get("date")) {
            Some(date) => {
                json!({"valid": true, "iso": iso(date), "timestamp": date.timestamp_millis()})
            }
            None => json!({"valid": false}),
        }))
    }),
    ("date-format", |_, _, params, _| {
        let date = required_date(params.get("date"))?;
        let options = params.get("options").and_then(Value::as_object);
        let option = |name| {
            options
                .and_then(|options| options.get(name))
                .and_then(Value::as_str)
        };
        let zone = option("timeZone").or_else(|| params.get("timeZone").and_then(Value::as_str));
        let date = if let Some(zone) = zone {
            let timezone = zone
                .parse::<Tz>()
                .map_err(|_| format!("Invalid time zone specified: {zone}"))?;
            date.with_timezone(&timezone).fixed_offset()
        } else {
            date.with_timezone(&Local).fixed_offset()
        };
        let locale = params
            .get("locale")
            .and_then(Value::as_str)
            .unwrap_or("en-US");
        let (year, month, day) = (option("year"), option("month"), option("day"));
        let numeric = |number: u32, width: Option<&str>| match width {
            Some("2-digit") => format!("{:02}", number % 100),
            _ => number.to_string(),
        };
        let year_text = numeric(date.year().unsigned_abs(), year);
        let month_text = match month {
            Some("long") => date.format("%B").to_string(),
            Some("short") => date.format("%b").to_string(),
            _ => numeric(date.month(), month),
        };
        let day_text = numeric(date.day(), day);
        let output = match (year, month, day) {
            (Some(_), None, None) => year_text,
            (None, Some(_), None) => month_text,
            (None, None, Some(_)) => day_text,
            (_, Some("long" | "short"), _) if locale == "en-US" => {
                format!("{month_text} {day_text}, {year_text}")
            }
            _ if locale == "en-US" => format!("{month_text}/{day_text}/{year_text}"),
            _ => format!("{day_text}/{month_text}/{year_text}"),
        };
        Ok(Some(json!(output)))
    }),
];

fn required_date(value: Option<&Value>) -> Result<DateTime<Utc>, String> {
    parse(value).ok_or_else(|| {
        format!(
            "Invalid date value: {}",
            value.map_or_else(|| "undefined".into(), js_string)
        )
    })
}

fn parse(value: Option<&Value>) -> Option<DateTime<Utc>> {
    let value = value?;
    if value.is_string() || value.is_array() {
        let text = js_string(value);
        let text = text.trim();
        for parser in [DateTime::parse_from_rfc3339, DateTime::parse_from_rfc2822] {
            if let Ok(date) = parser(text) {
                return from_millis(date.timestamp_millis() as f64);
            }
        }
        for format in ["%Y-%m-%d", "%m/%d/%Y", "%Y/%m/%d"] {
            if let Ok(date) = NaiveDate::parse_from_str(text, format) {
                return date.and_hms_opt(0, 0, 0).map(|date| date.and_utc());
            }
        }
        return NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S%.f")
            .ok()
            .and_then(|date| date.and_local_timezone(Local).earliest())
            .and_then(|date| from_millis(date.timestamp_millis() as f64));
    }
    from_millis(number(Some(value)))
}

fn from_millis(value: f64) -> Option<DateTime<Utc>> {
    if !value.is_finite() || value.abs() > 8.64e15 {
        return None;
    }
    DateTime::from_timestamp_millis(value as i64)
}

fn iso(date: DateTime<Utc>) -> String {
    date.to_rfc3339_opts(SecondsFormat::Millis, true)
}
