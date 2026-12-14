use crate::{Closure, Object, Registry};
use mercurio::transport::{BlockingTransport, Request, Response, Transport};
use mercurio::{Asset, Mercurio, Message, NotifyType};
use percent_encoding::percent_decode_str;
use reqwest::Url;
use serde_json::{json, Value};
use std::borrow::Cow;
use std::sync::Arc;

pub(super) fn register(registry: &mut Registry) -> Result<(), String> {
    registry.register(Closure {
        name: "notify.send".into(),
        namespace: None,
        aliases: Vec::new(),
        literal_parameters: Vec::new(),
        implicit_fields: Vec::new(),
        capabilities: Some(vec!["network".into()]),
        handler: crate::Handler::sync(|_, _, parameters, _| {
            send(parameters.unwrap_or(&Object::new())).map(Some)
        }),
        simulate: None,
    })
}

fn send(parameters: &Object) -> Result<Value, String> {
    let urls = parameters
        .get("urls")
        .and_then(Value::as_array)
        .filter(|urls| !urls.is_empty())
        .ok_or("Notification urls must be a non-empty array.")?;
    let body = parameters
        .get("body")
        .and_then(Value::as_str)
        .ok_or("Notification body must be a string.")?;
    let title = parameters
        .get("title")
        .map_or(Some(""), Value::as_str)
        .ok_or("Notification title must be a string.")?;
    let kind = parameters
        .get("type")
        .map_or(Some("info"), Value::as_str)
        .and_then(NotifyType::parse)
        .ok_or("Notification type must be info, success, warning, or failure.")?;

    let urls = urls
        .iter()
        .enumerate()
        .map(|(index, url)| {
            url.as_str()
                .map(str::trim)
                .filter(|url| !url.is_empty())
                .ok_or_else(|| invalid_url(index))
        })
        .collect::<Result<Vec<_>, _>>()?;
    let mut destinations = Vec::with_capacity(urls.len());
    for (index, url) in urls.into_iter().enumerate() {
        let url = apprise_url(url);
        let mut notifier = apprise_notifier(&url);
        notifier.add(&url).map_err(|_| invalid_url(index))?;
        destinations.push(notifier);
    }

    let message = Message::new(body).title(title).kind(kind);
    let failed: Vec<_> = destinations
        .iter()
        .enumerate()
        .filter(|(_, notifier)| !notifier.notify(&message).is_success())
        .map(|(index, _)| (index + 1).to_string())
        .collect();
    if !failed.is_empty() {
        return Err(format!(
            "Notification delivery failed for destination(s): {}.",
            failed.join(", ")
        ));
    }
    Ok(json!({ "sent": true, "destinations": destinations.len() }))
}

fn invalid_url(index: usize) -> String {
    format!("Invalid notification URL at destination {}.", index + 1)
}

fn apprise_url(url: &str) -> Cow<'_, str> {
    // Apprise advertises both spellings for the same Telegram service.
    match url.split_once("://") {
        Some((scheme, rest)) if scheme.eq_ignore_ascii_case("telegram") => {
            Cow::Owned(format!("tgram://{rest}"))
        }
        _ => Cow::Borrowed(url),
    }
}

fn apprise_notifier(url: &str) -> Mercurio {
    let notifier = match Url::parse(url) {
        Ok(parsed) if matches!(parsed.scheme(), "xml" | "xmls") => {
            let query = parsed
                .query_pairs()
                .filter_map(|(key, value)| {
                    let key = key.strip_prefix('-')?;
                    Some((
                        percent_decode_str(key).decode_utf8_lossy().into_owned(),
                        percent_decode_str(&value).decode_utf8_lossy().into_owned(),
                    ))
                })
                .collect();
            let custom_fields = parsed.query_pairs().any(|(key, _)| {
                key.strip_prefix(':').is_some_and(|name| {
                    percent_decode_str(name)
                        .any(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
                })
            });
            Mercurio::with_transport(Arc::new(XmlWebhookTransport {
                inner: BlockingTransport::new(),
                query,
                stock_schema: !custom_fields,
            }))
        }
        _ => Mercurio::new(),
    };
    notifier.app("Apprise").asset(Asset {
        theme: "default".into(),
        image_url_mask: Some(
            "https://github.com/caronc/apprise/raw/master/apprise/assets/themes/{THEME}/apprise-{TYPE}-{XY}{EXTENSION}".into(),
        ),
        ..Asset::default()
    })
}

// Mercurio 0.2.6 omits XML webhook query parameters and the Apprise schema
// declarations. Keep Mercurio's URL validation, payload formatting and delivery.
struct XmlWebhookTransport {
    inner: BlockingTransport,
    query: Vec<(String, String)>,
    stock_schema: bool,
}

impl Transport for XmlWebhookTransport {
    fn http(&self, request: &Request) -> mercurio::Result<Response> {
        let mut request = request.clone().query(&self.query);
        if let Ok(body) = std::str::from_utf8(&request.body) {
            let mut body = body.replacen(
                "xmlns:soapenv=\"http://schemas.xmlsoap.org/soap/envelope/\">",
                concat!(
                    "xmlns:soapenv=\"http://schemas.xmlsoap.org/soap/envelope/\"\n",
                    "    xmlns:xsd=\"http://www.w3.org/2001/XMLSchema\"\n",
                    "    xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\">"
                ),
                1,
            );
            if self.stock_schema {
                body = body.replacen(
                    "<Notification>",
                    concat!(
                        "<Notification xmlns:xsi=\"https://raw.githubusercontent.com/",
                        "caronc/apprise/master/apprise/assets/NotifyXML-1.1.xsd\">"
                    ),
                    1,
                );
            }
            request.body = body.into();
        }
        self.inner.http(&request)
    }
}
