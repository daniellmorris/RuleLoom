use crate::{Closure, Object, Registry};
use aws_sdk_s3::config::{Credentials, Region};
use aws_sdk_s3::presigning::PresigningConfig;
use aws_sdk_s3::primitives::ByteStream;
use aws_sdk_s3::Client;
use serde_json::{json, Value};
use std::time::Duration;

pub(super) fn register(registry: &mut Registry) -> Result<(), String> {
    for (name, presign) in [("s3.putObject", false), ("s3.getPresignedUrl", true)] {
        registry.register(Closure {
            name: name.into(),
            namespace: None,
            aliases: Vec::new(),
            literal_parameters: Vec::new(),
            implicit_fields: Vec::new(),
            capabilities: Some(vec!["network".into()]),
            handler: crate::Handler::sync(move |_, _, parameters, _| {
                let empty = Object::new();
                let parameters = parameters.unwrap_or(&empty);
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .map_err(|error| error.to_string())?;
                runtime.block_on(async {
                    let client = client(parameters)?;
                    let bucket = required(parameters, "bucket")?;
                    let key = required(parameters, "key")?;
                    if presign {
                        let seconds = parameters
                            .get("expiresIn")
                            .and_then(Value::as_u64)
                            .unwrap_or(900);
                        let config = PresigningConfig::expires_in(Duration::from_secs(seconds))
                            .map_err(|error| error.to_string())?;
                        let request = client
                            .get_object()
                            .bucket(bucket)
                            .key(key)
                            .presigned(config)
                            .await
                            .map_err(|error| error.to_string())?;
                        Ok(Some(
                            json!({"url": request.uri().to_string(), "expiresIn": seconds}),
                        ))
                    } else {
                        let body = super::binary_body(parameters.get("body"))?;
                        let output = client
                            .put_object()
                            .bucket(bucket)
                            .key(key)
                            .body(ByteStream::from(body))
                            .set_content_type(
                                parameters
                                    .get("contentType")
                                    .and_then(Value::as_str)
                                    .map(String::from),
                            )
                            .send()
                            .await
                            .map_err(|error| error.to_string())?;
                        let mut value = json!({"$metadata": {"httpStatusCode": 200}});
                        for (key, entry) in [
                            ("Expiration", output.expiration()),
                            ("ETag", output.e_tag()),
                            ("ChecksumCRC32", output.checksum_crc32()),
                            ("ChecksumCRC32C", output.checksum_crc32_c()),
                            ("ChecksumCRC64NVME", output.checksum_crc64_nvme()),
                            ("ChecksumSHA1", output.checksum_sha1()),
                            ("ChecksumSHA256", output.checksum_sha256()),
                            ("VersionId", output.version_id()),
                            ("SSECustomerAlgorithm", output.sse_customer_algorithm()),
                            ("SSECustomerKeyMD5", output.sse_customer_key_md5()),
                            ("SSEKMSKeyId", output.ssekms_key_id()),
                            (
                                "SSEKMSEncryptionContext",
                                output.ssekms_encryption_context(),
                            ),
                            (
                                "ServerSideEncryption",
                                output.server_side_encryption().map(|value| value.as_str()),
                            ),
                        ] {
                            if let Some(entry) = entry {
                                value[key] = json!(entry);
                            }
                        }
                        if let Some(size) = output.size() {
                            value["Size"] = json!(size);
                        }
                        if let Some(enabled) = output.bucket_key_enabled() {
                            value["BucketKeyEnabled"] = json!(enabled);
                        }
                        Ok(Some(value))
                    }
                })
            }),
            simulate: None,
        })?;
    }
    Ok(())
}

fn client(parameters: &Object) -> Result<Client, String> {
    let credentials = Credentials::new(
        required(parameters, "accessKeyId")?,
        required(parameters, "secretAccessKey")?,
        None,
        None,
        "ruleloom",
    );
    let mut config = aws_sdk_s3::config::Builder::new()
        .behavior_version_latest()
        .credentials_provider(credentials)
        .region(Region::new(required(parameters, "region")?.to_owned()));
    if let Some(endpoint) = parameters
        .get("endpoint")
        .and_then(Value::as_str)
        .filter(|endpoint| !endpoint.is_empty())
    {
        config = config.endpoint_url(endpoint).force_path_style(true);
    }
    Ok(Client::from_conf(config.build()))
}

fn required<'a>(parameters: &'a Object, name: &str) -> Result<&'a str, String> {
    parameters
        .get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("Missing required parameter \"{name}\"."))
}
