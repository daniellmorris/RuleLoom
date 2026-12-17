use crate::project::{compose_with, project_paths};
use crate::yaml::parse_document;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

pub(super) struct SourceFiles {
    root: PathBuf,
    files: BTreeMap<String, (PathBuf, String)>,
    revision: String,
}

impl SourceFiles {
    pub(super) fn read(root: &Path, allowed: &Path) -> Result<Self, String> {
        let root = root.canonicalize().map_err(|error| error.to_string())?;
        if !root.starts_with(allowed) || !root.is_file() {
            return Err("Runner YAML is outside the configured source directory.".into());
        }
        let mut remaining = 2 * 1024 * 1024;
        let root_text = read_text(&root, &mut remaining)?;
        let document = parse_document(&root_text, "Runner YAML")?;
        let mut files = BTreeMap::from([(String::new(), (root.clone(), root_text))]);
        if let Some(list) = document.get("files") {
            for (name, path) in project_paths(&root, list)? {
                if !path.starts_with(allowed) || !path.is_file() {
                    return Err(format!(
                        "{name} is outside the configured source directory or is not a file."
                    ));
                }
                let text = read_text(&path, &mut remaining)?;
                files.insert(name, (path, text));
            }
        }
        let mut hash = Sha256::new();
        for (name, (path, text)) in &files {
            for value in [
                name.as_bytes(),
                path.as_os_str().as_encoded_bytes(),
                text.as_bytes(),
            ] {
                hash.update(value.len().to_le_bytes());
                hash.update(value);
            }
        }
        Ok(Self {
            root,
            files,
            revision: format!("{:x}", hash.finalize()),
        })
    }

    pub(super) fn response(&self) -> Value {
        let files: BTreeMap<_, _> = self
            .files
            .iter()
            .map(|(name, (_, text))| (name, text))
            .collect();
        json!({
            "root": self.root.file_name().and_then(|name| name.to_str()).unwrap_or("runner.yaml"),
            "revision": self.revision,
            "files": files,
        })
    }

    pub(super) fn revision(&self) -> &str {
        &self.revision
    }

    pub(super) fn matches(&self, body: &Value) -> bool {
        body["revision"].as_str() == Some(&self.revision)
    }

    pub(super) fn save(&self, body: &Value) -> Result<(), String> {
        let changes = body["files"]
            .as_object()
            .ok_or("files must map existing YAML paths to text.")?;
        for (name, text) in changes {
            if !self.files.contains_key(name) || !text.is_string() {
                return Err("Only existing runner YAML files can be saved.".into());
            }
        }
        let content = |name: &str| -> Result<&str, String> {
            let (_, original) = self
                .files
                .get(name)
                .ok_or_else(|| format!("Unknown runner file: {name}"))?;
            Ok(changes
                .get(name)
                .and_then(Value::as_str)
                .unwrap_or(original))
        };
        let total = self.files.keys().try_fold(0usize, |size, name| {
            Ok::<_, String>(size + content(name)?.len())
        })?;
        if total > 2 * 1024 * 1024 {
            return Err("Runner source files exceed 2 MiB.".into());
        }
        let mut root = parse_document(content("")?, "Runner YAML")?;
        if !root.is_object() {
            return Err("Runner YAML must be a mapping.".into());
        }
        let original = parse_document(&self.files[""].1, "Runner YAML")?;
        if root.get("files") != original.get("files") {
            return Err("The project file list must be edited on the server.".into());
        }
        compose_with(&self.root, &mut root, |_, name| {
            parse_document(content(name)?, name)
        })?;
        let mut staged = Vec::new();
        for (name, _) in changes {
            let (path, original) = &self.files[name];
            let text = content(name)?;
            if text == original {
                continue;
            }
            let file = stage(path, text)?;
            let backup = stage(path, original)?;
            staged.push((path, file, backup));
        }
        let mut saved: Vec<(&PathBuf, tempfile::NamedTempFile)> = Vec::new();
        for (path, file, backup) in staged {
            if let Err(error) = file.persist(path) {
                for (written, original) in saved.into_iter().rev() {
                    if let Err(restore) = original.persist(written) {
                        return Err(format!(
                            "Save failed: {error}. Could not restore an earlier file: {restore}"
                        ));
                    }
                }
                return Err(error.to_string());
            }
            saved.push((path, backup));
        }
        Ok(())
    }
}

fn read_text(path: &Path, remaining: &mut usize) -> Result<String, String> {
    let mut text = String::new();
    std::fs::File::open(path)
        .map_err(|error| error.to_string())?
        .take((*remaining + 1) as u64)
        .read_to_string(&mut text)
        .map_err(|error| error.to_string())?;
    *remaining = remaining
        .checked_sub(text.len())
        .ok_or("Runner source files exceed 2 MiB.")?;
    Ok(text)
}

fn stage(path: &Path, text: &str) -> Result<tempfile::NamedTempFile, String> {
    let mut file = tempfile::NamedTempFile::new_in(path.parent().ok_or("Invalid YAML path.")?)
        .map_err(|error| error.to_string())?;
    file.as_file()
        .set_permissions(
            path.metadata()
                .map_err(|error| error.to_string())?
                .permissions(),
        )
        .map_err(|error| error.to_string())?;
    file.write_all(text.as_bytes())
        .and_then(|_| file.as_file().sync_all())
        .map_err(|error| error.to_string())?;
    Ok(file)
}
