use super::services::{add, provider_url, receive, required};
use crate::{Object, Registry};
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use reqwest::blocking::{Client, RequestBuilder};
use reqwest::Url;
use rsa::pkcs1::DecodeRsaPrivateKey;
use rsa::pkcs8::DecodePrivateKey;
use rsa::signature::{SignatureEncoding, Signer};
use rsa::{pkcs1v15::SigningKey, sha2::Sha256, RsaPrivateKey};
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

const TOKEN_URL: &str = "https://www.googleapis.com/oauth2/v4/token";

pub(super) fn register(registry: &mut Registry) -> Result<(), String> {
    add(registry, "google.sheets.append", |client, params| {
        let account = Account::from_params(params)?;
        let spreadsheet = required(params, "spreadsheetId")?;
        let range = component(required(params, "range")?);
        let mut endpoint = provider_url("https://sheets.googleapis.com")?;
        endpoint.set_path(&format!(
            "/v4/spreadsheets/{}/values/{range}:append",
            component(spreadsheet)
        ));
        endpoint
            .query_pairs_mut()
            .append_pair("valueInputOption", "RAW");
        let token = account.token(client, "https://www.googleapis.com/auth/spreadsheets", None)?;
        google_json(
            client
                .post(endpoint)
                .bearer_auth(token)
                .header("content-type", "application/json")
                .body(json!({"values": params.get("values")}).to_string()),
        )
    })?;
    add(registry, "google.gmail.send", |client, params| {
        let account = Account::from_params(params)?;
        let user = required(params, "user")?;
        let to = required(params, "to")?;
        let subject = required(params, "subject")?;
        let body = required(params, "body")?;
        let mut endpoint = provider_url("https://gmail.googleapis.com")?;
        endpoint.set_path(&format!(
            "/gmail/v1/users/{}/messages/send",
            component(user)
        ));
        let token = account.token(
            client,
            "https://www.googleapis.com/auth/gmail.send",
            Some(user),
        )?;
        let raw = URL_SAFE_NO_PAD.encode(format!("To: {to}\r\nSubject: {subject}\r\nContent-Type: text/plain; charset=\"UTF-8\"\r\n\r\n{body}"));
        google_json(
            client
                .post(endpoint)
                .bearer_auth(token)
                .header("content-type", "application/json")
                .body(json!({"raw": raw}).to_string()),
        )
    })?;
    add(registry, "google.drive.upload", |client, params| {
        let account = Account::from_params(params)?;
        let bucket = params
            .get("bucket")
            .and_then(Value::as_str)
            .unwrap_or("default");
        let filename = required(params, "filename")?;
        let content_type = params
            .get("contentType")
            .and_then(Value::as_str)
            .unwrap_or("application/octet-stream");
        let bytes = super::binary_body(params.get("buffer"))?;
        let token = account.token(
            client,
            concat!(
                "https://www.googleapis.com/auth/iam ",
                "https://www.googleapis.com/auth/cloud-platform ",
                "https://www.googleapis.com/auth/devstorage.full_control"
            ),
            None,
        )?;
        let mut upload = url(
            "https://storage.googleapis.com/upload/storage/v1/b",
            &[bucket, "o"],
        )?;
        upload
            .query_pairs_mut()
            .append_pair("name", filename)
            .append_pair("uploadType", "resumable");
        let start = client
            .post(upload.clone())
            .bearer_auth(&token)
            .header("content-type", "application/json")
            .header("x-upload-content-type", content_type)
            .body("{}")
            .send()
            .map_err(|error| error.without_url().to_string())?;
        let location = start
            .headers()
            .get("location")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        if !start.status().is_success() {
            let status = start.status().as_u16();
            let body = start.text().unwrap_or_default();
            let data = serde_json::from_str(&body).unwrap_or(Value::Null);
            return Err(google_error(status, &data));
        }
        let session = upload
            .join(&location.ok_or("Google Storage omitted the upload session URL.")?)
            .map_err(|_| "Invalid Google Storage upload session URL.")?;
        if session.origin() != upload.origin() {
            return Err("Google Storage upload session changed origin.".into());
        }
        let checksum = crc::Crc::<u32>::new(&crc::CRC_32_ISCSI).checksum(&bytes);
        let checksum = STANDARD.encode(checksum.to_be_bytes());
        let result = google_json(
            client
                .put(session)
                .bearer_auth(token)
                .header("content-range", "bytes 0-*/*")
                .body(bytes),
        )?;
        if result.get("crc32c").and_then(Value::as_str) != Some(checksum.as_str()) {
            return Err("Google Storage upload checksum did not match.".into());
        }
        let mut signed =
            Url::parse("https://storage.googleapis.com").map_err(|error| error.to_string())?;
        signed
            .path_segments_mut()
            .map_err(|_| "Invalid storage URL.")?
            .push(bucket);
        signed
            .path_segments_mut()
            .map_err(|_| "Invalid storage URL.")?
            .extend(filename.split('/'));
        let expires = now()?.saturating_add(3600);
        let signing = format!("GET\n\n\n{expires}\n{}", signed.path());
        let signature = STANDARD.encode(account.sign(&signing)?);
        signed
            .query_pairs_mut()
            .append_pair("GoogleAccessId", account.email)
            .append_pair("Expires", &expires.to_string())
            .append_pair("Signature", &signature);
        Ok(json!({"bucket": bucket, "filename": filename, "url": signed.to_string()}))
    })
}

struct Account<'a> {
    email: &'a str,
    key: SigningKey<Sha256>,
}

impl<'a> Account<'a> {
    fn from_params(parameters: &'a Object) -> Result<Self, String> {
        let credentials = parameters
            .get("serviceAccount")
            .and_then(Value::as_object)
            .ok_or("Google closure requires a serviceAccount.")?;
        let email = required(credentials, "client_email")?;
        let pem = required(credentials, "private_key")?;
        let private_key = RsaPrivateKey::from_pkcs8_pem(pem)
            .or_else(|_| RsaPrivateKey::from_pkcs1_pem(pem))
            .map_err(|_| "Invalid Google service account private key.")?;
        Ok(Self {
            email,
            key: SigningKey::new(private_key),
        })
    }

    fn sign(&self, data: &str) -> Result<Vec<u8>, String> {
        self.key
            .try_sign(data.as_bytes())
            .map(|signature| signature.to_vec())
            .map_err(|_| "Google service account signing failed.".into())
    }

    fn token(&self, client: &Client, scope: &str, subject: Option<&str>) -> Result<String, String> {
        let issued = now()?;
        let mut claims = json!({"iss": self.email, "scope": scope, "aud": TOKEN_URL, "iat": issued, "exp": issued + 3600});
        if let Some(subject) = subject {
            claims["sub"] = json!(subject);
        }
        let mut assertion = format!(
            "{}.{}",
            URL_SAFE_NO_PAD.encode(r#"{"alg":"RS256","typ":"JWT"}"#),
            URL_SAFE_NO_PAD.encode(claims.to_string())
        );
        let signature = self.sign(&assertion)?;
        assertion.push('.');
        assertion.push_str(&URL_SAFE_NO_PAD.encode(signature));
        let form = form_urlencoded::Serializer::new(String::new())
            .append_pair("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer")
            .append_pair("assertion", &assertion)
            .finish();
        let data = google_json(
            client
                .post(provider_url(TOKEN_URL)?)
                .header("content-type", "application/x-www-form-urlencoded")
                .body(form),
        )?;
        data.get("access_token")
            .and_then(Value::as_str)
            .map(String::from)
            .ok_or("Google token endpoint omitted the access token.".into())
    }
}

fn google_json(request: RequestBuilder) -> Result<Value, String> {
    let (status, data) = receive(request)?;
    if (200..300).contains(&status) {
        return Ok(data);
    }
    Err(google_error(status, &data))
}

fn google_error(status: u16, data: &Value) -> String {
    let message = data
        .get("error")
        .and_then(|error| error.get("message"))
        .or_else(|| data.get("error_description"))
        .or_else(|| data.get("error"))
        .and_then(Value::as_str);
    message
        .map(String::from)
        .unwrap_or_else(|| format!("Google API returned HTTP {status}."))
}

fn component(value: &str) -> impl std::fmt::Display + '_ {
    const ESCAPED: &percent_encoding::AsciiSet = &NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'!')
        .remove(b'~')
        .remove(b'*')
        .remove(b'\'')
        .remove(b'(')
        .remove(b')');
    utf8_percent_encode(value, ESCAPED)
}

fn url(base: &str, path: &[&str]) -> Result<Url, String> {
    let mut url = provider_url(base)?;
    url.path_segments_mut()
        .map_err(|_| "Invalid Google API URL.")?
        .extend(path);
    Ok(url)
}

fn now() -> Result<u64, String> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|time| time.as_secs())
        .map_err(|error| error.to_string())
}
