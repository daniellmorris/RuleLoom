use flate2::read::GzDecoder;
use reqwest::blocking::Client;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

const ARCHIVE_LIMIT: u64 = 128 * 1024 * 1024;
const EXTRACTED_LIMIT: u64 = 512 * 1024 * 1024;

#[derive(Deserialize, Serialize)]
struct Cache {
    commit: Option<String>,
    generation: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitHubPin {
    pub repo: String,
    pub reference: String,
    pub commit: Option<String>,
    pub digest: String,
    generation: String,
}

struct Source<'a> {
    repo: &'a str,
    reference: &'a str,
    integrity: Option<&'a str>,
    entry: &'a str,
}

pub(crate) fn resolve(spec: &Value, entry: Option<&str>) -> Result<(PathBuf, PathBuf), String> {
    resolve_tracked(spec, entry, None).map(|(root, entry, _)| (root, entry))
}

pub(crate) fn resolve_tracked(
    spec: &Value,
    entry: Option<&str>,
    pin: Option<&GitHubPin>,
) -> Result<(PathBuf, PathBuf, GitHubPin), String> {
    if tokio::runtime::Handle::try_current().is_ok() {
        return std::thread::scope(|scope| {
            scope
                .spawn(|| resolve_blocking(spec, entry, pin))
                .join()
                .map_err(|_| "GitHub plugin resolver failed.")?
        });
    }
    resolve_blocking(spec, entry, pin)
}

fn resolve_blocking(
    spec: &Value,
    entry: Option<&str>,
    pin: Option<&GitHubPin>,
) -> Result<(PathBuf, PathBuf, GitHubPin), String> {
    let source = Source {
        repo: spec
            .get("repo")
            .and_then(Value::as_str)
            .ok_or("GitHub plugin requires a repository.")?,
        reference: spec
            .get("ref")
            .and_then(Value::as_str)
            .ok_or("GitHub plugin requires a ref.")?,
        integrity: spec
            .get("integrity")
            .map(|value| value.as_str().ok_or("GitHub integrity must be a string."))
            .transpose()?,
        entry: entry.unwrap_or(""),
    };
    if source.repo.split('/').count() != 2
        || !source.repo.split('/').all(valid_component)
        || !source.reference.split('/').all(valid_component)
    {
        return Err("Invalid GitHub plugin repository or ref.".into());
    }
    if Path::new(source.entry)
        .components()
        .any(|part| !matches!(part, Component::Normal(_) | Component::CurDir))
    {
        return Err("GitHub plugin entry escapes the cache checkout.".into());
    }
    if source.integrity.is_some_and(|integrity| {
        !integrity
            .strip_prefix("sha256-")
            .is_some_and(|hex| hex.len() == 64 && hex.bytes().all(|byte| byte.is_ascii_hexdigit()))
    }) {
        return Err(
            "GitHub plugin integrity must be sha256- followed by 64 hexadecimal digits.".into(),
        );
    }
    let cache = cache_root()?;
    let key = format!(
        "{:x}",
        Sha256::digest(format!("{}@{}", source.repo, source.reference))
    );
    let directory = cache.join("rust-github").join(key);
    fs::create_dir_all(&directory).map_err(display)?;
    let lock = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(directory.join("refresh.lock"))
        .map_err(display)?;
    lock.lock().map_err(display)?;
    if let Some(pin) = pin {
        if pin.repo != source.repo
            || pin.reference != source.reference
            || !valid_component(&pin.generation)
        {
            return Err("Stored GitHub release does not match its plugin configuration.".into());
        }
        if commit_sha(source.reference)
            && pin
                .commit
                .as_deref()
                .is_none_or(|commit| !commit.eq_ignore_ascii_case(source.reference))
        {
            return Err("Stored GitHub release does not match the pinned commit.".into());
        }
        let generation = directory.join(&pin.generation);
        let actual = archive_digest(&generation.join("plugin.tgz"))?;
        if actual != pin.digest {
            return Err(format!(
                "Integrity mismatch for stored GitHub release {}@{}.",
                pin.repo, pin.reference
            ));
        }
        let (root, entry) = checkout(&generation, &source)?;
        return Ok((root, entry, pin.clone()));
    }
    let index = directory.join("current.json");
    let cached: Option<Cache> = fs::read(&index)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok());
    let existing = cached
        .as_ref()
        .filter(|cache| valid_component(&cache.generation))
        .map(|cache| directory.join(&cache.generation))
        .filter(|path| path.join("checkout").is_dir() && path.join("plugin.tgz").is_file());
    let legacy = if source.integrity.is_none() {
        cache
            .join(format!(
                "{}@{}",
                source.repo.replace('/', "_"),
                source.reference
            ))
            .canonicalize()
            .ok()
    } else {
        None
    };
    let pinned = commit_sha(source.reference);
    if pinned {
        if let Some(existing) = &existing {
            if verify(&existing.join("plugin.tgz"), &source).is_ok() {
                return tracked_checkout(
                    existing,
                    &source,
                    cached.as_ref().and_then(|cache| cache.commit.clone()),
                );
            }
        } else if let Some(legacy) = &legacy {
            return legacy_checkout(legacy, &source);
        }
    }

    let client = Client::builder()
        .user_agent("rule-loom-runner")
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(display)?;
    let latest = if pinned {
        Some(source.reference.to_ascii_lowercase())
    } else {
        fetch_commit(&client, &source).ok()
    };
    if let Some(existing) = &existing {
        if (latest.is_none() || latest == cached.as_ref().and_then(|cache| cache.commit.clone()))
            && verify(&existing.join("plugin.tgz"), &source).is_ok()
        {
            return tracked_checkout(
                existing,
                &source,
                cached.as_ref().and_then(|cache| cache.commit.clone()),
            );
        }
    }
    if latest.is_none() {
        if let Some(legacy) = &legacy {
            return legacy_checkout(legacy, &source);
        }
    }
    let staging = tempfile::Builder::new()
        .prefix("checkout-")
        .tempdir_in(&directory)
        .map_err(display)?;
    let archive = staging.path().join("plugin.tgz");
    // The archive for a named ref may differ byte-for-byte from the SHA archive.
    let download_ref = if source.integrity.is_some() {
        source.reference
    } else {
        latest.as_deref().unwrap_or(source.reference)
    };
    download(&client, &source, download_ref, &archive)?;
    verify(&archive, &source)?;
    if !pinned
        && source.integrity.is_some()
        && latest.is_some()
        && fetch_commit(&client, &source).ok() != latest
    {
        return Err(format!(
            "GitHub ref {}@{} changed during download. Retry the load.",
            source.repo, source.reference
        ));
    }
    let checkout_dir = staging.path().join("checkout");
    fs::create_dir(&checkout_dir).map_err(display)?;
    extract(&archive, &checkout_dir)?;
    let (root, entry) = checkout(staging.path(), &source)?;
    if !(entry.is_file()
        && entry
            .extension()
            .is_some_and(|ext| ext == "yaml" || ext == "yml")
        && entry
            .file_name()
            .is_some_and(|name| name != "ruleloom.manifest.yaml"))
        && !entry
            .ancestors()
            .take_while(|path| path.starts_with(&root))
            .any(|path| path.join("ruleloom.manifest.yaml").is_file())
    {
        return Err("Missing ruleloom.manifest.yaml for GitHub plugin.".into());
    }
    let generation = staging
        .path()
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("Invalid GitHub cache generation.")?
        .to_owned();
    let meta = Cache {
        commit: latest.clone(),
        generation,
    };
    let mut pointer = tempfile::NamedTempFile::new_in(&directory).map_err(display)?;
    serde_json::to_writer(&mut pointer, &meta).map_err(display)?;
    pointer.flush().map_err(display)?;
    pointer.persist(&index).map_err(display)?;
    tracked_checkout(&staging.keep(), &source, latest)
}

pub(super) fn cache_root() -> Result<PathBuf, String> {
    std::env::var_os("RULELOOM_PLUGIN_CACHE_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".rule-loom/plugins"))
        })
        .ok_or("GitHub plugin cache directory is unavailable.")
        .map_err(str::to_owned)
}

pub(super) fn valid_component(part: &str) -> bool {
    !part.is_empty()
        && part != "."
        && part != ".."
        && part
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
}

fn commit_sha(value: &str) -> bool {
    value.len() == 40 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn endpoint(env: &str, default: &str, components: &[&str]) -> Result<Url, String> {
    let base = std::env::var(env).unwrap_or_else(|_| default.to_owned());
    let mut url = Url::parse(&base).map_err(display)?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !(url.scheme() == "https"
            || (url.scheme() == "http"
                && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))))
    {
        return Err(format!(
            "Invalid GitHub endpoint in {env}. Use HTTPS or loopback HTTP."
        ));
    }
    url.path_segments_mut()
        .map_err(|_| "Invalid GitHub endpoint.")?
        .pop_if_empty()
        .extend(components);
    Ok(url)
}

fn fetch_commit(client: &Client, source: &Source<'_>) -> Result<String, String> {
    let (owner, repo) = source.repo.split_once('/').unwrap();
    let url = endpoint(
        "RULELOOM_GITHUB_API_URL",
        "https://api.github.com",
        &["repos", owner, repo, "commits", source.reference],
    )?;
    let response = client
        .get(url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .map_err(display)?;
    if !response.status().is_success() {
        return Err(format!(
            "GitHub commit lookup failed: {}",
            response.status()
        ));
    }
    let data: Value = serde_json::from_reader(response.take(1024 * 1024)).map_err(display)?;
    data.get("sha")
        .and_then(Value::as_str)
        .filter(|sha| commit_sha(sha))
        .map(str::to_ascii_lowercase)
        .ok_or_else(|| "GitHub returned an invalid commit SHA.".into())
}

fn download(
    client: &Client,
    source: &Source<'_>,
    reference: &str,
    archive: &Path,
) -> Result<(), String> {
    let (owner, repo) = source.repo.split_once('/').unwrap();
    let components: Vec<_> = [owner, repo, "tar.gz"]
        .into_iter()
        .chain(reference.split('/'))
        .collect();
    let url = endpoint(
        "RULELOOM_GITHUB_ARCHIVE_URL",
        "https://codeload.github.com",
        &components,
    )?;
    let response = client
        .get(url)
        .header("Accept-Encoding", "identity")
        .send()
        .map_err(display)?;
    if !response.status().is_success() {
        return Err(format!(
            "Failed to download GitHub plugin {}@{}: {}",
            source.repo,
            source.reference,
            response.status()
        ));
    }
    let mut output = File::create(archive).map_err(display)?;
    if io::copy(&mut response.take(ARCHIVE_LIMIT + 1), &mut output).map_err(display)?
        > ARCHIVE_LIMIT
    {
        return Err("GitHub plugin archive exceeds the size limit.".into());
    }
    Ok(())
}

fn archive_digest(archive: &Path) -> Result<String, String> {
    let mut hash = Sha256::new();
    if io::copy(
        &mut File::open(archive)
            .map_err(display)?
            .take(ARCHIVE_LIMIT + 1),
        &mut hash,
    )
    .map_err(display)?
        > ARCHIVE_LIMIT
    {
        return Err("GitHub plugin archive exceeds the size limit.".into());
    }
    Ok(format!("sha256-{:x}", hash.finalize()))
}

fn tracked_checkout(
    generation: &Path,
    source: &Source<'_>,
    commit: Option<String>,
) -> Result<(PathBuf, PathBuf, GitHubPin), String> {
    let (root, entry) = checkout(generation, source)?;
    let digest = archive_digest(&generation.join("plugin.tgz"))?;
    let generation = generation
        .file_name()
        .and_then(|part| part.to_str())
        .ok_or("Invalid GitHub cache generation.")?
        .to_owned();
    Ok((
        root,
        entry,
        GitHubPin {
            repo: source.repo.into(),
            reference: source.reference.into(),
            commit,
            digest,
            generation,
        },
    ))
}

fn legacy_checkout(
    root: &Path,
    source: &Source<'_>,
) -> Result<(PathBuf, PathBuf, GitHubPin), String> {
    let (root, entry) = resolve_entry(root, source.entry)?;
    Ok((
        root,
        entry,
        GitHubPin {
            repo: source.repo.into(),
            reference: source.reference.into(),
            commit: None,
            digest: String::new(),
            generation: String::new(),
        },
    ))
}

fn verify(archive: &Path, source: &Source<'_>) -> Result<(), String> {
    if let Some(expected) = source.integrity {
        let digest = archive_digest(archive)?;
        if !digest.eq_ignore_ascii_case(expected) {
            return Err(format!(
                "Integrity mismatch for {}@{}. Expected {expected} got {digest}",
                source.repo, source.reference
            ));
        }
    }
    Ok(())
}

fn extract(archive: &Path, directory: &Path) -> Result<(), String> {
    let mut archive = tar::Archive::new(
        GzDecoder::new(File::open(archive).map_err(display)?).take(EXTRACTED_LIMIT),
    );
    let mut root = None;
    for (index, entry) in archive.entries().map_err(display)?.enumerate() {
        if index >= 100_000 {
            return Err("GitHub plugin archive has too many entries.".into());
        }
        let mut entry = entry.map_err(display)?;
        let kind = entry.header().entry_type();
        // GitHub's git archives carry the commit ID in a global PAX header.
        // The header is metadata, so it never becomes a checkout path.
        if kind.is_pax_global_extensions() {
            continue;
        }
        let path = entry.path().map_err(display)?;
        let mut parts = path.components();
        let Some(Component::Normal(top)) = parts.next() else {
            return Err("Invalid GitHub archive entry.".into());
        };
        if root.get_or_insert_with(|| top.to_owned()) != top {
            return Err("GitHub archive contains multiple top-level directories.".into());
        }
        let mut destination = directory.to_path_buf();
        for part in parts {
            if let Component::Normal(part) = part {
                destination.push(part);
            } else {
                return Err("GitHub archive entry escapes the checkout.".into());
            }
        }
        if kind.is_dir() {
            fs::create_dir_all(destination).map_err(display)?;
        } else if kind.is_file() && destination != directory {
            fs::create_dir_all(destination.parent().unwrap()).map_err(display)?;
            let mut file = File::create_new(destination).map_err(display)?;
            if io::copy(&mut entry, &mut file).map_err(display)? != entry.size() {
                return Err("Truncated GitHub archive entry.".into());
            }
        } else {
            return Err(
                "GitHub plugin archives must contain only regular files and directories.".into(),
            );
        }
    }
    let mut remainder = archive.into_inner();
    io::copy(&mut remainder, &mut io::sink()).map_err(display)?;
    if remainder.limit() == 0 {
        return Err("GitHub plugin archive exceeds the extracted size limit.".into());
    }
    Ok(())
}

fn checkout(generation: &Path, source: &Source<'_>) -> Result<(PathBuf, PathBuf), String> {
    resolve_entry(&generation.join("checkout"), source.entry)
}

fn resolve_entry(root: &Path, entry: &str) -> Result<(PathBuf, PathBuf), String> {
    let root = root.canonicalize().map_err(display)?;
    let path = root
        .join(entry)
        .canonicalize()
        .map_err(|error| format!("GitHub plugin entry \"{entry}\": {error}"))?;
    if !path.starts_with(&root) {
        return Err("GitHub plugin entry escapes the cache checkout.".into());
    }
    Ok((root, path))
}

fn display(error: impl std::fmt::Display) -> String {
    error.to_string()
}
