use super::{config_source, inline_config_at, Config, Record};
use crate::config::GitHubPins;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::PathBuf;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Release {
    pub id: String,
    pub applied_at: String,
    pub base_path: String,
    pub content: String,
    pub directory: PathBuf,
    pub pins: GitHubPins,
}

impl Release {
    pub fn replayable(&self) -> bool {
        self.pins
            .values()
            .all(|pin| pin.commit.is_some() && !pin.digest.is_empty())
    }

    pub fn fingerprint(&self) -> String {
        format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&json!({
                    "basePath": self.base_path,
                    "content": self.content,
                    "directory": self.directory,
                    "plugins": self.plugins(),
                }))
                .expect("Release metadata serializes")
            )
        )
    }

    pub fn plugins(&self) -> Value {
        json!(self
            .pins
            .values()
            .map(|pin| json!({
                "repo": pin.repo, "ref": pin.reference, "commit": pin.commit, "digest": pin.digest,
            }))
            .collect::<Vec<_>>())
    }

    pub fn summary(&self) -> Value {
        json!({
            "id": self.id, "appliedAt": self.applied_at, "basePath": self.base_path,
            "plugins": self.plugins(), "replayable": self.replayable(),
        })
    }
}

pub(super) fn plan<'a>(
    record: &'a Record,
    body: &Value,
) -> Result<(Config, String, Option<&'a Release>), String> {
    if let Some(id) = body.get("rollbackTo").and_then(Value::as_str) {
        let release = record
            .history
            .iter()
            .find(|release| release.id == id)
            .ok_or("Runner release not found.")?;
        if !release.replayable() {
            return Err("This release does not have a verified GitHub commit to restore.".into());
        }
        return Ok((
            match &record.config {
                Config::Path(path) => Config::Path(path.clone()),
                Config::Inline { .. } => {
                    inline_config_at(release.content.clone(), Some(release.directory.clone()))?
                }
            },
            release.base_path.clone(),
            Some(release),
        ));
    }
    let config = match config_source(body)? {
        Some(config) => config,
        None if body.get("basePath").is_some() => match &record.config {
            Config::Path(path) => Config::Path(path.clone()),
            Config::Inline { content, .. } => inline_config_at(
                content.clone(),
                Some(record.active_release().directory.clone()),
            )?,
        },
        None => return Err("configPath, configContent, or basePath is required".into()),
    };
    let base = body
        .get("basePath")
        .and_then(Value::as_str)
        .unwrap_or(&record.site)
        .to_owned();
    Ok((config, base, None))
}
