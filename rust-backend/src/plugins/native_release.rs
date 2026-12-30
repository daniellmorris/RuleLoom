use reqwest::blocking::{Client, Response};
use reqwest::header::{ACCEPT, LOCATION};
use reqwest::Url;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::github::{cache_root, valid_component};

const MAX_LIBRARY_BYTES: u64 = 128 * 1024 * 1024;
const MAX_METADATA_BYTES: u64 = 2 * 1024 * 1024;

pub(crate) fn resolve(spec: &Value) -> Result<PathBuf, String> {
    let source = Release::parse(spec, target()?)?;
    let allowed = std::env::var("RULELOOM_NATIVE_GITHUB_REPOS").unwrap_or_default();
    if !allowed
        .split(',')
        .any(|repo| repo.trim().eq_ignore_ascii_case(source.repo))
    {
        return Err(format!(
            "Native GitHub release repository {} is not enabled in RULELOOM_NATIVE_GITHUB_REPOS.",
            source.repo
        ));
    }
    let cache = cache_root()?;
    let resolve = || {
        cached_library(&cache, &source, |file| {
            let mut bytes = download(&source)?.take(MAX_LIBRARY_BYTES + 1);
            if io::copy(&mut bytes, file).map_err(display)? > MAX_LIBRARY_BYTES {
                return Err("Native plugin release asset exceeds the maximum size.".into());
            }
            Ok(())
        })
    };
    // reqwest's blocking client owns a runtime and must be dropped outside a Tokio runtime.
    if tokio::runtime::Handle::try_current().is_ok() {
        return std::thread::scope(|scope| {
            scope
                .spawn(resolve)
                .join()
                .map_err(|_| "Native GitHub release resolver failed.")?
        });
    }
    resolve()
}

fn target() -> Result<&'static str, String> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") if cfg!(target_env = "gnu") => Ok("x86_64-unknown-linux-gnu"),
        ("linux", "aarch64") if cfg!(target_env = "gnu") => Ok("aarch64-unknown-linux-gnu"),
        ("macos", "x86_64") => Ok("x86_64-apple-darwin"),
        ("macos", "aarch64") => Ok("aarch64-apple-darwin"),
        ("windows", "x86_64") if cfg!(target_env = "msvc") => Ok("x86_64-pc-windows-msvc"),
        ("windows", "aarch64") if cfg!(target_env = "msvc") => Ok("aarch64-pc-windows-msvc"),
        _ => Err("Native GitHub releases are unsupported for this runner target.".into()),
    }
}

struct Release<'a> {
    repo: &'a str,
    tag: &'a str,
    asset: String,
    digest: String,
}

impl<'a> Release<'a> {
    fn parse(spec: &'a Value, platform: &str) -> Result<Self, String> {
        let repo = spec["repo"]
            .as_str()
            .ok_or("Native GitHub release requires a repository.")?;
        let tag = spec["tag"]
            .as_str()
            .ok_or("Native GitHub release requires an explicit tag.")?;
        let name = spec["name"]
            .as_str()
            .ok_or("Native GitHub release requires a name.")?;
        if repo.split('/').count() != 2
            || !repo.split('/').all(valid_component)
            || !valid_component(tag)
            || !valid_component(name)
            || name.len() > 128
        {
            return Err("Invalid native GitHub release repository, tag, or name.".into());
        }
        let digest = spec["integrity"][platform]
            .as_str()
            .and_then(|value| value.strip_prefix("sha256-"))
            .filter(|value| value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit()))
            .ok_or_else(|| {
                format!("Native GitHub release requires a sha256- checksum for {platform}.")
            })?
            .to_ascii_lowercase();
        let suffix = if platform.ends_with("-apple-darwin") {
            ".dylib"
        } else if platform.ends_with("-windows-msvc") {
            ".dll"
        } else {
            ".so"
        };
        Ok(Self {
            repo,
            tag,
            asset: format!("{name}-{platform}{suffix}"),
            digest,
        })
    }
}

fn cached_library(
    cache: &Path,
    source: &Release<'_>,
    download_to: impl FnOnce(&mut File) -> Result<(), String>,
) -> Result<PathBuf, String> {
    let directory = cache.join("rust-native-releases").join(&source.digest);
    fs::create_dir_all(&directory).map_err(display)?;
    let directory = directory.canonicalize().map_err(display)?;
    let lock = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(directory.join("download.lock"))
        .map_err(display)?;
    lock.lock().map_err(display)?;
    let destination = directory.join(&source.asset);
    if verify(&destination, source).is_ok() {
        return Ok(destination);
    }

    let mut temporary = tempfile::NamedTempFile::new_in(&directory).map_err(display)?;
    download_to(temporary.as_file_mut())?;
    temporary.flush().map_err(display)?;
    verify(temporary.path(), source)?;
    temporary.as_file().sync_all().map_err(display)?;
    temporary.persist(&destination).map_err(display)?;
    Ok(destination)
}

fn verify(path: &Path, source: &Release<'_>) -> Result<(), String> {
    let metadata = path.symlink_metadata().map_err(display)?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_LIBRARY_BYTES {
        return Err(
            "Native plugin release library is not a regular file of an allowed size.".into(),
        );
    }
    let mut hash = Sha256::new();
    let mut bytes = File::open(path)
        .map_err(display)?
        .take(MAX_LIBRARY_BYTES + 1);
    let count = io::copy(&mut bytes, &mut hash).map_err(display)?;
    if count > MAX_LIBRARY_BYTES || format!("{:x}", hash.finalize()) != source.digest {
        return Err(format!(
            "Native plugin integrity mismatch for {}@{} ({}).",
            source.repo, source.tag, source.asset
        ));
    }
    Ok(())
}

fn download(source: &Release<'_>) -> Result<Response, String> {
    let client = Client::builder()
        .user_agent("rule-loom-runner")
        .timeout(Duration::from_secs(45))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(display)?;
    let token = std::env::var("RULELOOM_GITHUB_TOKEN")
        .ok()
        .filter(|value| !value.is_empty());
    let response = if let Some(token) = token {
        let release = client
            .get(format!(
                "https://api.github.com/repos/{}/releases/tags/{}",
                source.repo, source.tag
            ))
            .bearer_auth(&token)
            .header(ACCEPT, "application/vnd.github+json")
            .send()
            .map_err(display)?
            .error_for_status()
            .map_err(display)?;
        let mut body = Vec::new();
        release
            .take(MAX_METADATA_BYTES + 1)
            .read_to_end(&mut body)
            .map_err(display)?;
        if body.len() as u64 > MAX_METADATA_BYTES {
            return Err("Native GitHub release metadata exceeds the maximum size.".into());
        }
        let release: Value = serde_json::from_slice(&body).map_err(display)?;
        let asset_id = release["assets"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|asset| asset["name"].as_str() == Some(&source.asset))
            .and_then(|asset| asset["id"].as_u64())
            .ok_or_else(|| format!("Native GitHub release is missing asset {}.", source.asset))?;
        client
            .get(format!(
                "https://api.github.com/repos/{}/releases/assets/{asset_id}",
                source.repo
            ))
            .bearer_auth(token)
            .header(ACCEPT, "application/octet-stream")
            .send()
            .map_err(display)?
    } else {
        client
            .get(format!(
                "https://github.com/{}/releases/download/{}/{}",
                source.repo, source.tag, source.asset
            ))
            .send()
            .map_err(display)?
    };
    follow_download(&client, response)
}

fn follow_download(client: &Client, mut response: Response) -> Result<Response, String> {
    for _ in 0..=3 {
        if response.status().is_success() {
            return Ok(response);
        }
        if !response.status().is_redirection() {
            return Err(format!(
                "GitHub release asset download returned HTTP {}.",
                response.status().as_u16()
            ));
        }
        let location = response
            .headers()
            .get(LOCATION)
            .and_then(|value| value.to_str().ok())
            .ok_or("GitHub release redirect has no valid location.")?;
        let url = response.url().join(location).map_err(display)?;
        if !allowed_redirect(&url) {
            return Err(
                "GitHub release download redirected outside the allowed GitHub asset hosts.".into(),
            );
        }
        // The asset URL is signed by GitHub. Never forward the GitHub token.
        response = client
            .get(url)
            .send()
            .map_err(|error| display(error.without_url()))?;
    }
    Err("GitHub release asset redirected too many times.".into())
}

fn allowed_redirect(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(
            url.host_str(),
            Some(
                "github.com"
                    | "release-assets.githubusercontent.com"
                    | "objects.githubusercontent.com"
            )
        )
}

fn display(error: impl std::fmt::Display) -> String {
    error.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_only_the_pinned_platform_library() {
        let config = serde_json::json!({
            "repo": "owner/plugin", "tag": "v1.2.3", "name": "lan-device",
            "integrity": {"aarch64-apple-darwin": format!("sha256-{}", "A".repeat(64))}
        });
        let release = Release::parse(&config, "aarch64-apple-darwin").unwrap();
        assert_eq!(release.asset, "lan-device-aarch64-apple-darwin.dylib");
        assert_eq!(release.digest, "a".repeat(64));
        assert!(Release::parse(&config, "x86_64-unknown-linux-gnu").is_err());
    }

    #[test]
    fn only_reuses_valid_cache_and_never_installs_mismatched_download() {
        let cache = tempfile::tempdir().unwrap();
        let payload = b"test library bytes";
        let release = Release {
            repo: "owner/plugin",
            tag: "v1",
            asset: "test.so".into(),
            digest: format!("{:x}", Sha256::digest(payload)),
        };
        let initial = cached_library(cache.path(), &release, |file| {
            file.write_all(payload).map_err(display)
        })
        .unwrap();
        let reused =
            cached_library(cache.path(), &release, |_| panic!("must use the cache")).unwrap();
        assert_eq!(initial, reused);
        fs::write(&initial, b"corrupt").unwrap();
        let failed = cached_library(cache.path(), &release, |file| {
            file.write_all(b"wrong download").map_err(display)
        });
        assert!(failed.unwrap_err().contains("integrity mismatch"));
        assert_eq!(fs::read(&initial).unwrap(), b"corrupt");
        let repaired = cached_library(cache.path(), &release, |file| {
            file.write_all(payload).map_err(display)
        })
        .unwrap();
        assert_eq!(fs::read(repaired).unwrap(), payload);
    }

    #[test]
    fn rejects_non_github_and_insecure_redirects() {
        for url in [
            "https://release-assets.githubusercontent.com/asset",
            "https://objects.githubusercontent.com/asset",
        ] {
            assert!(allowed_redirect(&Url::parse(url).unwrap()));
        }
        for url in [
            "https://release-assets.githubusercontent.com.example.org/asset",
            "http://release-assets.githubusercontent.com/asset",
            "https://release-assets.githubusercontent.com:444/asset",
            "https://user@github.com/asset",
        ] {
            assert!(!allowed_redirect(&Url::parse(url).unwrap()));
        }
    }
}
