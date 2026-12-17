use crate::values::json_number;
use crate::{Closure, Object, Registry};
use chrono::{DateTime, NaiveDate, NaiveDateTime, SecondsFormat, Utc};
use serde_json::{json, Value};
use sqlx::mysql::MySqlRow;
use sqlx::postgres::{PgRow, PgValueFormat};
use sqlx::{
    Column, Connection, Executor, MySql, MySqlConnection, PgConnection, Postgres, Row, Statement,
    TypeInfo, ValueRef,
};

pub(super) fn register_mysql(registry: &mut Registry) -> Result<(), String> {
    add(registry, "mysql.query", mysql)
}

pub(super) fn register_postgres(registry: &mut Registry) -> Result<(), String> {
    add(registry, "postgres.query", postgres)
}

fn add(
    registry: &mut Registry,
    name: &str,
    query: fn(&Object) -> Result<Value, String>,
) -> Result<(), String> {
    registry.register(Closure {
        name: name.into(),
        namespace: None,
        aliases: Vec::new(),
        literal_parameters: Vec::new(),
        implicit_fields: Vec::new(),
        capabilities: Some(vec!["database".into(), "network".into()]),
        handler: crate::Handler::sync(move |_, _, parameters, _| {
            query(parameters.unwrap_or(&Object::new())).map(Some)
        }),
        simulate: None,
    })
}

fn runtime() -> Result<tokio::runtime::Runtime, String> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| error.to_string())
}

fn required<'a>(parameters: &'a Object, name: &str) -> Result<&'a str, String> {
    parameters
        .get(name)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("Missing required parameter \"{name}\"."))
}

fn postgres(parameters: &Object) -> Result<Value, String> {
    let connection = required(parameters, "connectionString")?;
    let text = required(parameters, "text")?;
    let values = parameters
        .get("values")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    runtime()?
        .block_on(async {
            let mut connection = PgConnection::connect(connection).await?;
            let statement = connection.prepare(text).await?;
            let mut query = sqlx::query::<Postgres>(text);
            let types = match statement.parameters() {
                Some(sqlx::Either::Left(types)) => types,
                _ => &[],
            };
            for (index, value) in values.iter().enumerate() {
                let kind = types.get(index).map(TypeInfo::name).unwrap_or("");
                if value.is_null() {
                    // An untyped SQL NULL lets the server retain the statement's inferred type.
                    query = query.bind(PgNull);
                    continue;
                }
                query =
                    match kind {
                        "BOOL" => query.bind(value.as_bool()),
                        "INT2" => query.bind(
                            value
                                .as_i64()
                                .and_then(|value| i16::try_from(value).ok())
                                .ok_or_else(|| {
                                    sqlx::Error::Protocol("Invalid INT2 parameter.".into())
                                })?,
                        ),
                        "INT4" => query.bind(
                            value
                                .as_i64()
                                .and_then(|value| i32::try_from(value).ok())
                                .ok_or_else(|| {
                                    sqlx::Error::Protocol("Invalid INT4 parameter.".into())
                                })?,
                        ),
                        "INT8" => query.bind(value.as_i64().ok_or_else(|| {
                            sqlx::Error::Protocol("Invalid INT8 parameter.".into())
                        })?),
                        "FLOAT4" => query.bind(value.as_f64().map(|value| value as f32)),
                        "FLOAT8" => query.bind(value.as_f64()),
                        "JSON" | "JSONB" => query.bind(sqlx::types::Json(value)),
                        _ => match value {
                            Value::Bool(value) => query.bind(*value),
                            Value::Number(value) => query.bind(value.as_f64()),
                            Value::String(value) => query.bind(value),
                            value => query.bind(sqlx::types::Json(value)),
                        },
                    };
            }
            if statement.columns().is_empty() {
                let count = query.execute(&mut connection).await?.rows_affected();
                let command = text
                    .split_whitespace()
                    .next()
                    .unwrap_or("")
                    .to_ascii_uppercase();
                let count = [
                    "INSERT", "UPDATE", "DELETE", "MERGE", "MOVE", "FETCH", "COPY",
                ]
                .contains(&command.as_str())
                .then_some(count);
                Ok(json!({"rows": [], "rowCount": count}))
            } else {
                let rows = query
                    .fetch_all(&mut connection)
                    .await?
                    .iter()
                    .map(postgres_row)
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(json!({"rowCount": rows.len(), "rows": rows}))
            }
        })
        .map_err(|error: sqlx::Error| error.to_string())
}

fn postgres_row(row: &PgRow) -> Result<Value, sqlx::Error> {
    let mut output = Object::new();
    for (index, column) in row.columns().iter().enumerate() {
        let kind = column.type_info().name();
        let value = if row.try_get_raw(index)?.is_null() {
            Value::Null
        } else {
            match kind {
                "BOOL" => json!(row.try_get::<bool, _>(index)?),
                "INT2" => json!(row.try_get::<i16, _>(index)?),
                "INT4" => json!(row.try_get::<i32, _>(index)?),
                "INT8" => json!(row.try_get::<i64, _>(index)?.to_string()),
                "BOOL[]" => json!(row.try_get::<Vec<Option<bool>>, _>(index)?),
                "INT2[]" => json!(row.try_get::<Vec<Option<i16>>, _>(index)?),
                "INT4[]" => json!(row.try_get::<Vec<Option<i32>>, _>(index)?),
                "INT8[]" => json!(row
                    .try_get::<Vec<Option<i64>>, _>(index)?
                    .into_iter()
                    .map(|value| value.map(|number| number.to_string()))
                    .collect::<Vec<_>>()),
                "TEXT[]" | "VARCHAR[]" | "BPCHAR[]" => {
                    json!(row.try_get::<Vec<Option<String>>, _>(index)?)
                }
                "JSON[]" | "JSONB[]" => {
                    json!(row.try_get::<Vec<Option<sqlx::types::Json<Value>>>, _>(index)?)
                }
                "FLOAT4" => json_number(f64::from(row.try_get::<f32, _>(index)?)),
                "FLOAT8" => json_number(row.try_get::<f64, _>(index)?),
                "NUMERIC" => json!(postgres_numeric(row, index)?),
                "JSON" | "JSONB" => row.try_get::<sqlx::types::Json<Value>, _>(index)?.0,
                "UUID" => json!(row.try_get::<sqlx::types::Uuid, _>(index)?.to_string()),
                "BYTEA" => json!({"type": "Buffer", "data": row.try_get::<Vec<u8>, _>(index)?}),
                "TIMESTAMP" => json!(row
                    .try_get::<NaiveDateTime, _>(index)?
                    .and_utc()
                    .to_rfc3339_opts(SecondsFormat::Millis, true)),
                "TIMESTAMPTZ" => json!(row
                    .try_get::<DateTime<Utc>, _>(index)?
                    .to_rfc3339_opts(SecondsFormat::Millis, true)),
                "DATE" => json!(row
                    .try_get::<NaiveDate, _>(index)?
                    .format("%Y-%m-%dT00:00:00.000Z")
                    .to_string()),
                _ => json!(row.try_get_unchecked::<String, _>(index)?),
            }
        };
        output.insert(column.name().into(), value);
    }
    Ok(Value::Object(output))
}

fn postgres_numeric(row: &PgRow, index: usize) -> Result<String, sqlx::Error> {
    let value = row.try_get_raw(index)?;
    if value.format() == PgValueFormat::Text {
        return row.try_get_unchecked(index);
    }
    let bytes = value
        .as_bytes()
        .map_err(|source| sqlx::Error::ColumnDecode {
            index: index.to_string(),
            source,
        })?;
    let Some([sign_hi, sign_lo, scale_hi, scale_lo]) = bytes.get(4..8) else {
        return Err(sqlx::Error::Protocol(
            "Invalid PostgreSQL numeric header".into(),
        ));
    };
    let special = match u16::from_be_bytes([*sign_hi, *sign_lo]) {
        0xC000 => Some("NaN"),
        0xD000 => Some("Infinity"),
        0xF000 => Some("-Infinity"),
        _ => None,
    };
    if let Some(special) = special {
        return Ok(special.into());
    }
    let scale = i64::from(u16::from_be_bytes([*scale_hi, *scale_lo]));
    let decimal = row.try_get::<sqlx::types::BigDecimal, _>(index)?;
    Ok(decimal.with_scale(scale).to_plain_string())
}

fn mysql(parameters: &Object) -> Result<Value, String> {
    let uri = required(parameters, "uri")?;
    let text = required(parameters, "sql")?;
    let values = parameters
        .get("values")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    runtime()?.block_on(async {
        let mut connection = MySqlConnection::connect(uri).await?;
        let statement = connection.prepare(text).await?;
        let mut query = sqlx::query::<MySql>(text);
        for value in values {
            query = match value {
                Value::Null => query.bind(Option::<String>::None),
                Value::Bool(value) => query.bind(*value),
                Value::Number(value) => query.bind(value.as_f64()),
                Value::String(value) => query.bind(value),
                value => query.bind(sqlx::types::Json(value)),
            };
        }
        if statement.columns().is_empty() {
            let result = query.execute(&mut connection).await?;
            Ok(json!({"rows": {"affectedRows": result.rows_affected(), "insertId": result.last_insert_id()}}))
        } else {
            let rows = query.fetch_all(&mut connection).await?.iter().map(mysql_row).collect::<Result<Vec<_>, _>>()?;
            Ok(json!({"rows": rows}))
        }
    }).map_err(|error: sqlx::Error| error.to_string())
}

fn mysql_row(row: &MySqlRow) -> Result<Value, sqlx::Error> {
    let mut output = Object::new();
    for (index, column) in row.columns().iter().enumerate() {
        let kind = column.type_info().name();
        let value = if row.try_get_raw(index)?.is_null() {
            Value::Null
        } else {
            match kind {
                "BOOLEAN" | "TINYINT" | "SMALLINT" | "MEDIUMINT" | "INT" | "BIGINT" => {
                    json!(row.try_get_unchecked::<i64, _>(index)?)
                }
                kind if kind.ends_with(" UNSIGNED") => {
                    json!(row.try_get_unchecked::<u64, _>(index)?)
                }
                "FLOAT" | "DOUBLE" => json_number(row.try_get_unchecked::<f64, _>(index)?),
                "DECIMAL" => json!(row
                    .try_get::<sqlx::types::BigDecimal, _>(index)?
                    .to_string()),
                "JSON" => row.try_get::<sqlx::types::Json<Value>, _>(index)?.0,
                "DATE" => json!(row
                    .try_get::<NaiveDate, _>(index)?
                    .format("%Y-%m-%dT00:00:00.000Z")
                    .to_string()),
                "DATETIME" | "TIMESTAMP" => json!(row
                    .try_get::<NaiveDateTime, _>(index)?
                    .and_utc()
                    .to_rfc3339_opts(SecondsFormat::Millis, true)),
                "BINARY" | "VARBINARY" | "BLOB" | "TINYBLOB" | "MEDIUMBLOB" | "LONGBLOB"
                | "BIT" => {
                    json!({"type": "Buffer", "data": row.try_get_unchecked::<Vec<u8>, _>(index)?})
                }
                _ => json!(row.try_get_unchecked::<String, _>(index)?),
            }
        };
        output.insert(column.name().into(), value);
    }
    Ok(Value::Object(output))
}

// PostgreSQL uses OID 0 for an unspecified parameter type.
struct PgNull;

impl sqlx::Type<Postgres> for PgNull {
    fn type_info() -> sqlx::postgres::PgTypeInfo {
        sqlx::postgres::PgTypeInfo::with_oid(sqlx::postgres::types::Oid(0))
    }
}

impl sqlx::Encode<'_, Postgres> for PgNull {
    fn encode_by_ref(
        &self,
        _: &mut sqlx::postgres::PgArgumentBuffer,
    ) -> Result<sqlx::encode::IsNull, sqlx::error::BoxDynError> {
        Ok(sqlx::encode::IsNull::Yes)
    }
}
