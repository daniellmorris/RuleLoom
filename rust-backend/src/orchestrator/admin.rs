use axum::{
    body::to_bytes,
    extract::Request,
    http::{header, HeaderValue, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
    Json,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as BASE64, Engine};
use ring::hmac;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

const COOKIE: &str = "__Host-ruleloom-session";
const LIFETIME: i64 = 8 * 60 * 60;
const JWT_HEADER: &str = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9";

pub(super) struct Admin {
    username: String,
    password_hash: [u8; 32],
    signing_key: hmac::Key,
}

#[derive(Deserialize, Serialize)]
struct Claims {
    sub: String,
    exp: i64,
}

#[derive(Deserialize)]
struct Credentials {
    username: String,
    password: String,
}

impl Admin {
    pub(super) fn load() -> Result<Option<Self>, String> {
        let vars = [
            "RULE_LOOM_ADMIN_USERNAME",
            "RULE_LOOM_ADMIN_PASSWORD",
            "RULE_LOOM_JWT_SECRET",
        ];
        let files = ["RULE_LOOM_ADMIN_PASSWORD_FILE", "RULE_LOOM_JWT_SECRET_FILE"];
        if vars
            .iter()
            .chain(&files)
            .all(|name| std::env::var_os(name).is_none())
        {
            return Ok(None);
        }
        let get = |name| {
            std::env::var(name)
                .ok()
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| format!("{name} is required for admin login."))
        };
        let username = get(vars[0])?;
        let read_secret = |name, file_var| {
            let Some(path) = std::env::var_os(file_var) else {
                return get(name);
            };
            if std::env::var_os(name).is_some() {
                return Err(format!("Set only one of {name} or {file_var}."));
            }
            let contents = std::fs::read_to_string(path)
                .map_err(|error| format!("Could not read {file_var}: {error}"))?;
            let value = contents.trim_end_matches(['\n', '\r']);
            if value.trim().is_empty() {
                return Err(format!("{file_var} must contain a value."));
            }
            Ok(value.to_owned())
        };
        let password = read_secret(vars[1], files[0])?;
        let secret = read_secret(vars[2], files[1])?;
        if secret.len() < 32 {
            return Err("RULE_LOOM_JWT_SECRET must be at least 32 bytes.".into());
        }
        Ok(Some(Self {
            username,
            password_hash: Sha256::digest(password).into(),
            signing_key: hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes()),
        }))
    }

    pub(super) fn verifies(&self, token: &str) -> bool {
        let Some((signed, signature)) = token.rsplit_once('.') else {
            return false;
        };
        let Some((header, payload)) = signed.split_once('.') else {
            return false;
        };
        if header != JWT_HEADER || token.len() > 4096 {
            return false;
        }
        let Ok(signature) = BASE64.decode(signature) else {
            return false;
        };
        if hmac::verify(&self.signing_key, signed.as_bytes(), &signature).is_err() {
            return false;
        }
        BASE64
            .decode(payload)
            .ok()
            .and_then(|value| serde_json::from_slice::<Claims>(&value).ok())
            .is_some_and(|claims| {
                claims.sub == self.username && claims.exp > chrono::Utc::now().timestamp()
            })
    }

    pub(super) fn cookie_authorized(&self, request: &Request) -> bool {
        if !matches!(*request.method(), Method::GET | Method::HEAD) && cross_origin(request) {
            return false;
        }
        request
            .headers()
            .get_all(header::COOKIE)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .flat_map(|value| value.split(';'))
            .filter_map(|pair| pair.trim().split_once('='))
            .any(|(name, value)| name == COOKIE && self.verifies(value))
    }

    pub(super) async fn login(&self, request: Request) -> Response {
        if cross_origin(&request)
            || !request
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .is_some_and(|value| value.split(';').next() == Some("application/json"))
        {
            return super::error(403, "Sign in from the RuleLoom editor.");
        }
        let Ok(bytes) = to_bytes(request.into_body(), 4096).await else {
            return super::error(413, "Login request is too large.");
        };
        let Ok(credentials) = serde_json::from_slice::<Credentials>(&bytes) else {
            return super::error(400, "Enter a username and password.");
        };
        let supplied = Sha256::digest(credentials.password);
        let password_ok = bool::from(supplied.as_slice().ct_eq(&self.password_hash));
        if credentials.username != self.username || !password_ok {
            return super::error(401, "Invalid username or password.");
        }
        let claims = Claims {
            sub: self.username.clone(),
            exp: chrono::Utc::now().timestamp() + LIFETIME,
        };
        let Ok(payload) = serde_json::to_vec(&claims) else {
            return super::error(500, "Could not create an admin session.");
        };
        let signed = format!("{JWT_HEADER}.{}", BASE64.encode(payload));
        let signature = hmac::sign(&self.signing_key, signed.as_bytes());
        let jwt = format!("{signed}.{}", BASE64.encode(signature.as_ref()));
        session_response(&jwt, LIFETIME)
    }
}

fn cross_origin(request: &Request) -> bool {
    let headers = request.headers();
    if let Some(site) = headers.get("sec-fetch-site") {
        return site != "same-origin" && site != "none";
    }
    headers.get(header::ORIGIN).is_some_and(|origin| {
        let authority = origin
            .to_str()
            .ok()
            .and_then(|value| value.parse::<Uri>().ok())
            .and_then(|uri| uri.authority().cloned());
        match (authority, headers.get(header::HOST)) {
            (Some(authority), Some(host)) => host != authority.as_str(),
            _ => true,
        }
    })
}

pub(super) fn logout(request: &Request) -> Response {
    if cross_origin(request) {
        return super::error(403, "Sign out from the RuleLoom editor.");
    }
    session_response("", 0)
}

fn session_response(jwt: &str, max_age: i64) -> Response {
    let mut response = Json(json!({})).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    let cookie =
        format!("{COOKIE}={jwt}; Max-Age={max_age}; Path=/; Secure; HttpOnly; SameSite=Strict");
    response
        .headers_mut()
        .insert(header::SET_COOKIE, HeaderValue::from_str(&cookie).unwrap());
    response
}

pub(super) fn auth_required(admin: bool) -> Response {
    let mut response = super::error(StatusCode::UNAUTHORIZED.as_u16(), "Unauthorized");
    if admin {
        response
            .headers_mut()
            .insert("x-ruleloom-auth", HeaderValue::from_static("admin"));
    }
    response
}
