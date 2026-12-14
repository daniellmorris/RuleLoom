use axum::body::Body;
use axum::http::{HeaderMap, Method, Request, StatusCode, Uri};
use axum::response::Response;
use std::path::{Path, PathBuf};
use tower::ServiceExt;
use tower_http::services::{ServeDir, ServeFile};

pub(super) struct Assets {
    editor: Option<PathBuf>,
    admin: Option<PathBuf>,
}

impl Assets {
    pub(super) fn discover(config: &Path) -> Self {
        let directories = [
            std::env::current_dir().ok(),
            std::env::current_exe()
                .ok()
                .and_then(|path| path.parent().map(Path::to_path_buf)),
            config
                .canonicalize()
                .ok()
                .and_then(|path| path.parent().map(Path::to_path_buf)),
        ];
        let locate = |package| {
            directories
                .iter()
                .flatten()
                .flat_map(|path| path.ancestors())
                .map(|root| root.join("packages").join(package).join("dist"))
                .find(|path| path.join("index.html").is_file())
        };
        Self {
            editor: locate("ui-v2"),
            admin: locate("rule-loom-orchestrator-ui"),
        }
    }

    pub(super) async fn serve(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
    ) -> Option<Response> {
        if method != Method::GET && method != Method::HEAD {
            return None;
        }
        let path = uri.path();
        if let Some(admin) = &self.admin {
            if let Some(suffix) = path.strip_prefix("/admin/") {
                let suffix = format!("/{suffix}");
                return match file(admin, method, &suffix, headers).await {
                    Some(response) => Some(response),
                    None => Some(
                        ServeFile::new(admin.join("index.html"))
                            .oneshot(request(method, "/", headers)?)
                            .await
                            .ok()?
                            .map(Body::new),
                    ),
                };
            }
            if path == "/admin" {
                return Some(axum::response::IntoResponse::into_response((
                    StatusCode::MOVED_PERMANENTLY,
                    [("location", "/admin/")],
                )));
            }
        }
        file(self.editor.as_deref()?, method, path, headers).await
    }
}

async fn file(root: &Path, method: &Method, path: &str, headers: &HeaderMap) -> Option<Response> {
    let decoded = percent_encoding::percent_decode_str(path)
        .decode_utf8()
        .ok()?;
    if decoded.split('/').any(|segment| segment.starts_with('.')) {
        return None;
    }
    let response = ServeDir::new(root)
        .oneshot(request(method, path, headers)?)
        .await
        .ok()?;
    (response.status() != StatusCode::NOT_FOUND).then(|| response.map(Body::new))
}

fn request(method: &Method, path: &str, headers: &HeaderMap) -> Option<Request<Body>> {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .body(Body::empty())
        .ok()?;
    *request.headers_mut() = headers.clone();
    Some(request)
}
