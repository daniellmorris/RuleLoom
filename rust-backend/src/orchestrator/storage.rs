use super::{inline_config_at, Config, Record, Release};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::{sqlite::SqliteConnectOptions, Connection, Row, SqliteConnection};
use std::io::Write;
use std::path::{Path, PathBuf};

pub(super) enum Store {
    Memory,
    File(PathBuf),
    Sqlite(Box<SqliteConnectOptions>),
}

pub(super) struct Stored {
    pub id: String,
    pub site: String,
    pub config: Config,
    pub created_at: String,
    pub history: Vec<Release>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Index {
    version: u32,
    #[serde(default)]
    runners: Vec<IndexEntry>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct IndexEntry {
    id: String,
    base_path: String,
    config: PathBuf,
    #[serde(default)]
    managed: bool,
    created_at: String,
    updated_at: String,
    #[serde(default)]
    history: Vec<Release>,
}

impl Store {
    pub fn configured(config: &Value, base: &Path) -> Result<Self, String> {
        let driver = std::env::var("RULE_LOOM_STORAGE_DRIVER")
            .ok()
            .or_else(|| {
                config
                    .pointer("/storage/driver")
                    .and_then(Value::as_str)
                    .map(String::from)
            })
            .unwrap_or_else(|| "file".into());
        match driver.as_str() {
            "memory" => Ok(Self::Memory),
            "file" => {
                let path = std::env::var("RULE_LOOM_STORAGE_DIR")
                    .ok()
                    .or_else(|| {
                        config
                            .pointer("/storage/directory")
                            .and_then(Value::as_str)
                            .map(String::from)
                    })
                    .unwrap_or_else(|| ".ruleloom".into());
                let directory =
                    std::path::absolute(base.join(path)).map_err(|error| error.to_string())?;
                std::fs::create_dir_all(directory.join("runners"))
                    .map_err(|error| error.to_string())?;
                Ok(Self::File(directory))
            }
            "sqlite" | "prisma" => {
                let url = std::env::var("RULE_LOOM_DATABASE_URL")
                    .ok()
                    .or_else(|| {
                        config
                            .pointer("/storage/databaseUrl")
                            .and_then(Value::as_str)
                            .map(String::from)
                    })
                    .ok_or("SQLite storage requires a database URL.")?;
                let filename = url
                    .strip_prefix("file:")
                    .ok_or("SQLite storage requires a SQLite file URL.")?;
                let path =
                    std::path::absolute(base.join(filename)).map_err(|error| error.to_string())?;
                let options = SqliteConnectOptions::new()
                    .filename(path)
                    .create_if_missing(true);
                sqlite(&options, |connection| {
                    Box::pin(async move {
                        sqlx::query(r#"CREATE TABLE IF NOT EXISTS "RunnerConfig" ("id" TEXT NOT NULL PRIMARY KEY, "basePath" TEXT NOT NULL, "configPath" TEXT, "configContent" TEXT, "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" DATETIME NOT NULL)"#).execute(&mut *connection).await?;
                        sqlx::query(r#"CREATE UNIQUE INDEX IF NOT EXISTS "RunnerConfig_basePath_key" ON "RunnerConfig"("basePath")"#).execute(&mut *connection).await?;
                        let columns = sqlx::query("PRAGMA table_info(RunnerConfig)")
                            .fetch_all(&mut *connection)
                            .await?;
                        if !columns
                            .iter()
                            .any(|column| column.get::<String, _>("name") == "releaseHistory")
                        {
                            sqlx::query(r#"ALTER TABLE "RunnerConfig" ADD COLUMN "releaseHistory" TEXT NOT NULL DEFAULT '[]'"#)
                                .execute(&mut *connection).await?;
                        }
                        Ok(())
                    })
                })?;
                Ok(Self::Sqlite(Box::new(options)))
            }
            _ => Err(format!("Unknown runner storage driver \"{driver}\".")),
        }
    }

    pub fn driver(&self) -> &str {
        match self {
            Self::Memory => "memory",
            Self::File(_) => "file",
            Self::Sqlite(_) => "sqlite",
        }
    }

    pub fn list(&self) -> Result<Vec<Stored>, String> {
        match self {
            Self::Memory => Ok(Vec::new()),
            Self::File(directory) => Ok(read_index(directory)?
                .runners
                .into_iter()
                .map(|entry| {
                    let path = directory.join(&entry.config);
                    let config = if entry.managed {
                        let content =
                            std::fs::read_to_string(path).map_err(|error| error.to_string())?;
                        inline_config_at(
                            content,
                            entry
                                .history
                                .last()
                                .map(|release| release.directory.clone()),
                        )?
                    } else {
                        Config::Path(path)
                    };
                    Ok(Stored {
                        id: entry.id,
                        site: entry.base_path,
                        config,
                        created_at: entry.created_at,
                        history: entry.history,
                    })
                })
                .collect::<Result<Vec<_>, String>>()?),
            Self::Sqlite(options) => {
                let rows = sqlite(options, |connection| {
                    Box::pin(async move {
                        sqlx::query(r#"SELECT "id", "basePath", "configPath", "configContent", "releaseHistory", CAST("createdAt" AS TEXT) AS "createdAt" FROM "RunnerConfig" ORDER BY "createdAt""#)
                        .fetch_all(connection).await
                    })
                })?;
                rows.iter()
                    .map(|row| {
                        let id: String = row.get("id");
                        let site: String = row.get("basePath");
                        let history: Vec<Release> = serde_json::from_str(row.get("releaseHistory"))
                            .map_err(|error| error.to_string())?;
                        let config =
                            if let Some(content) = row.get::<Option<String>, _>("configContent") {
                                inline_config_at(
                                    content,
                                    history.last().map(|release| release.directory.clone()),
                                )?
                            } else {
                                let path = row
                                    .get::<Option<String>, _>("configPath")
                                    .ok_or("Persisted runner has no document.")?;
                                Config::Path(path.into())
                            };
                        let raw: String = row.get("createdAt");
                        let created_at = raw
                            .parse::<i64>()
                            .ok()
                            .and_then(chrono::DateTime::from_timestamp_millis)
                            .or_else(|| {
                                chrono::DateTime::parse_from_rfc3339(&raw)
                                    .ok()
                                    .map(|date| date.to_utc())
                            })
                            .or_else(|| {
                                chrono::NaiveDateTime::parse_from_str(&raw, "%Y-%m-%d %H:%M:%S%.f")
                                    .ok()
                                    .map(|date| date.and_utc())
                            })
                            .ok_or("Invalid SQLite runner creation time.")?
                            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                        Ok(Stored {
                            id,
                            site,
                            config,
                            created_at,
                            history,
                        })
                    })
                    .collect()
            }
        }
    }

    pub fn save(&self, record: &Record) -> Result<(), String> {
        match self {
            Self::Memory => Ok(()),
            Self::File(directory) => save_file(directory, record),
            Self::Sqlite(options) => {
                let id = record.id.clone();
                let site = record.site.clone();
                let (path, content) = match &record.config {
                    Config::Path(path) => (Some(path.to_string_lossy().into_owned()), None),
                    Config::Inline { content, .. } => (None, Some(content.clone())),
                };
                let history =
                    serde_json::to_string(&record.history).map_err(|error| error.to_string())?;
                let created = chrono::DateTime::parse_from_rfc3339(&record.created_at)
                    .map_err(|error| error.to_string())?
                    .timestamp_millis();
                sqlite(options, move |connection| {
                    Box::pin(async move {
                        sqlx::query(r#"INSERT INTO "RunnerConfig" ("id","basePath","configPath","configContent","createdAt","updatedAt","releaseHistory") VALUES (?,?,?,?,?,?,?) ON CONFLICT("id") DO UPDATE SET "basePath"=excluded."basePath", "configPath"=excluded."configPath", "configContent"=excluded."configContent", "updatedAt"=excluded."updatedAt","releaseHistory"=excluded."releaseHistory""#)
                       .bind(id).bind(site).bind(path).bind(content).bind(created).bind(chrono::Utc::now().timestamp_millis()).bind(history).execute(&mut *connection).await?;
                        Ok(())
                    })
                })
            }
        }
    }

    pub fn delete(&self, id: &str) -> Result<(), String> {
        match self {
            Self::Memory => Ok(()),
            Self::File(directory) => {
                let mut index = read_index(directory)?;
                let previous = index.runners.iter().find(|entry| entry.id == id).cloned();
                index.runners.retain(|entry| entry.id != id);
                write_index(directory, &index)?;
                if let Some(old) = previous.filter(|entry| entry.managed) {
                    remove_managed(directory, &old.config);
                }
                Ok(())
            }
            Self::Sqlite(options) => {
                let id = id.to_owned();
                sqlite(options, move |connection| {
                    Box::pin(async move {
                        sqlx::query(r#"DELETE FROM "RunnerConfig" WHERE "id" = ?"#)
                            .bind(id)
                            .execute(connection)
                            .await?;
                        Ok(())
                    })
                })
            }
        }
    }
}

fn save_file(directory: &Path, record: &Record) -> Result<(), String> {
    let mut index = read_index(directory)?;
    let prior = index
        .runners
        .iter()
        .find(|entry| entry.id == record.id)
        .cloned();
    if index
        .runners
        .iter()
        .any(|entry| entry.base_path == record.site && entry.id != record.id)
    {
        return Err(format!(
            "Runner base path \"{}\" already exists.",
            record.site
        ));
    }
    let mut rollback = None;
    let (config, managed) = match &record.config {
        Config::Path(path) => {
            if let Some(prior) = prior
                .as_ref()
                .filter(|prior| directory.join(&prior.config) == *path)
            {
                (prior.config.clone(), prior.managed)
            } else {
                (path.clone(), false)
            }
        }
        Config::Inline { content, .. } => {
            let filename = managed_name(&record.id, content);
            let path = PathBuf::from("runners").join(filename);
            let full = managed_path(directory, &path)?;
            if !full.exists() {
                atomic_write(&full, content)?;
                rollback = Some(path.clone());
            }
            (path, true)
        }
    };
    let entry = IndexEntry {
        id: record.id.clone(),
        base_path: record.site.clone(),
        config,
        managed,
        created_at: record.created_at.clone(),
        updated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        history: record.history.clone(),
    };
    if let Some(current) = index.runners.iter_mut().find(|entry| entry.id == record.id) {
        *current = entry.clone();
    } else {
        index.runners.push(entry.clone());
    }
    if let Err(error) = write_index(directory, &index) {
        if let Some(path) = rollback {
            remove_managed(directory, &path);
        }
        return Err(error);
    }
    if let Some(prior) = prior.filter(|prior| prior.managed && prior.config != entry.config) {
        remove_managed(directory, &prior.config);
    }
    Ok(())
}

fn managed_name(id: &str, content: &str) -> String {
    let name: String = id
        .chars()
        .map(|value| {
            if value.is_ascii_alphanumeric() || "._-".contains(value) {
                value.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .take(48)
        .collect();
    let digest = format!(
        "{:x}",
        Sha256::new()
            .chain_update(id)
            .chain_update([0])
            .chain_update(content)
            .finalize()
    );
    format!("{}-{}.yaml", name.trim_matches('-'), &digest[..16])
}

fn managed_path(directory: &Path, path: &Path) -> Result<PathBuf, String> {
    let root = directory
        .join("runners")
        .canonicalize()
        .map_err(|error| error.to_string())?;
    let target = directory.join(path);
    let parent = target
        .parent()
        .ok_or("Invalid workspace runner path.")?
        .canonicalize()
        .map_err(|error| error.to_string())?;
    if parent != root
        || std::fs::symlink_metadata(&target).is_ok_and(|meta| meta.file_type().is_symlink())
    {
        return Err(
            "Managed runner configurations must stay inside the workspace runners directory."
                .into(),
        );
    }
    Ok(target)
}

fn remove_managed(directory: &Path, path: &Path) {
    if let Ok(path) = managed_path(directory, path) {
        let _ = std::fs::remove_file(path);
    }
}

fn read_index(directory: &Path) -> Result<Index, String> {
    let path = directory.join("workspace.yaml");
    match std::fs::read_to_string(path) {
        Ok(text) => {
            let index: Index = serde_saphyr::from_str(&text).map_err(|error| error.to_string())?;
            if index.version != 1 {
                return Err("Unsupported runner workspace version.".into());
            }
            Ok(index)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Index {
            version: 1,
            runners: Vec::new(),
        }),
        Err(error) => Err(error.to_string()),
    }
}

fn write_index(directory: &Path, index: &Index) -> Result<(), String> {
    let text = serde_saphyr::to_string(index).map_err(|error| error.to_string())?;
    atomic_write(&directory.join("workspace.yaml"), &text)
}

fn atomic_write(target: &Path, text: &str) -> Result<(), String> {
    let dir = target.parent().ok_or("Invalid persistence path.")?;
    let mut temporary = tempfile::NamedTempFile::new_in(dir).map_err(|error| error.to_string())?;
    temporary
        .write_all(text.as_bytes())
        .map_err(|error| error.to_string())?;
    temporary
        .as_file()
        .sync_all()
        .map_err(|error| error.to_string())?;
    temporary
        .persist(target)
        .map_err(|error| error.to_string())?;
    Ok(())
}

type SqliteOperation<'a, T> =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<T, sqlx::Error>> + Send + 'a>>;

fn sqlite<T: Send>(
    options: &SqliteConnectOptions,
    operation: impl for<'a> FnOnce(&'a mut SqliteConnection) -> SqliteOperation<'a, T> + Send,
) -> Result<T, String> {
    let run = || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|error| error.to_string())?
            .block_on(async {
                let mut connection = SqliteConnection::connect_with(options).await?;
                operation(&mut connection).await
            })
            .map_err(|error| error.to_string())
    };
    if tokio::runtime::Handle::try_current().is_ok() {
        std::thread::scope(|scope| {
            scope
                .spawn(run)
                .join()
                .map_err(|_| "SQLite worker failed.")?
        })
    } else {
        run()
    }
}
