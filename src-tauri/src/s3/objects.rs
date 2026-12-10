//! Single-object commands: listing, metadata, ACLs, deletes, folders, URLs.

use super::*;

#[tauri::command]
pub(crate) async fn list_objects(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    bucket: String,
    prefix: String,
    delimiter: String,
    continuation_token: String,
) -> Result<ListObjectsResponse, String> {
    // Listing the bucket root with an empty prefix is legitimate, so this uses
    // the permissive validator rather than the mutating one.
    validate_bucket_name(&bucket)?;
    validate_list_prefix(&prefix, "Prefix")?;
    let client = require_client(&state, &connection_id, None)?;
    let cancel = client.token();

    let mut req = client
        .list_objects_v2()
        .bucket(&bucket)
        .max_keys(1000)
        .encoding_type(EncodingType::Url);

    if !prefix.is_empty() {
        req = req.prefix(&prefix);
    }
    if !delimiter.is_empty() {
        req = req.delimiter(&delimiter);
    }
    if !continuation_token.is_empty() {
        req = req.continuation_token(&continuation_token);
    }

    let request = req.send();
    let output = tokio::select! {
        _ = cancel.cancelled() => return Err(cancelled_error()),
        result = request => result,
    }
    .map_err(|e| {
        format!(
            "Failed to list objects: {}",
            redact_sensitive(&e.to_string())
        )
    })?;

    let encoding = listed_encoding_for(&bucket, &output);
    let objects = output
        .contents()
        .iter()
        .map(|obj| {
            let key = encoding.decode(obj.key().unwrap_or_default());
            let is_folder = key.ends_with('/');
            ObjectInfo {
                key,
                size: obj.size().unwrap_or(0),
                last_modified: obj
                    .last_modified()
                    .map(|d| d.to_string())
                    .unwrap_or_default(),
                is_folder,
            }
        })
        .collect();

    let prefixes = output
        .common_prefixes()
        .iter()
        .filter_map(|p| p.prefix().map(|prefix| encoding.decode(prefix)))
        .collect();

    let truncated = output.is_truncated().unwrap_or(false);
    let next_continuation_token = output.next_continuation_token().unwrap_or("").to_string();

    Ok(ListObjectsResponse {
        objects,
        prefixes,
        truncated,
        next_continuation_token,
    })
}

#[tauri::command]
pub(crate) async fn head_object(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    bucket: String,
    key: String,
) -> Result<HeadObjectResponse, String> {
    validate_bucket_name(&bucket)?;
    validate_readable_key(&key, "Object key")?;
    let client = require_client(&state, &connection_id, None)?;
    let cancel = client.token();

    let request = client.head_object().bucket(&bucket).key(&key).send();
    let output = tokio::select! {
        _ = cancel.cancelled() => return Err(cancelled_error()),
        result = request => result,
    }
    .map_err(|e| {
        format!(
            "Failed to get object info: {}",
            redact_sensitive(&e.to_string())
        )
    })?;

    let metadata = output
        .metadata()
        .map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        .unwrap_or_default();

    Ok(HeadObjectResponse {
        content_type: output.content_type().unwrap_or("").to_string(),
        content_length: output.content_length().unwrap_or(0),
        last_modified: output
            .last_modified()
            .map(|d| d.to_string())
            .unwrap_or_default(),
        etag: output.e_tag().unwrap_or("").to_string(),
        storage_class: output
            .storage_class()
            .map(|s| s.as_str().to_string())
            .unwrap_or_default(),
        cache_control: output.cache_control().unwrap_or("").to_string(),
        content_disposition: output.content_disposition().unwrap_or("").to_string(),
        content_encoding: output.content_encoding().unwrap_or("").to_string(),
        server_side_encryption: output
            .server_side_encryption()
            .map(|s| s.as_str().to_string())
            .unwrap_or_default(),
        metadata,
    })
}

#[tauri::command]
pub(crate) async fn object_exists(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    bucket: String,
    key: String,
) -> Result<bool, String> {
    validate_bucket_name(&bucket)?;
    validate_readable_key(&key, "Object key")?;
    let client = require_client(&state, &connection_id, None)?;
    let cancel = client.token();

    let request = client.head_object().bucket(&bucket).key(&key).send();
    let result = tokio::select! {
        _ = cancel.cancelled() => return Err(cancelled_error()),
        result = request => result,
    };
    match result {
        Ok(_) => Ok(true),
        Err(err) => {
            use aws_sdk_s3::error::SdkError;
            match err {
                SdkError::ServiceError(ctx) => {
                    let status = ctx.raw().status().as_u16();
                    if status == 404 {
                        Ok(false)
                    } else {
                        Err(format!(
                            "Failed to check object existence (HTTP {}): {}",
                            status,
                            redact_sensitive(&String::from_utf8_lossy(
                                ctx.raw().body().bytes().unwrap_or(&[])
                            ))
                        ))
                    }
                }
                other => Err(format!(
                    "Failed to check object existence: {}",
                    redact_sensitive(&format!("{:?}", other))
                )),
            }
        }
    }
}

#[tauri::command]
pub(crate) async fn update_metadata(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    bucket: String,
    key: String,
    content_type: String,
    metadata: HashMap<String, String>,
) -> Result<(), String> {
    // Resolve the client first so a disconnect cancels the storage-gate and
    // lease waits behind a long-running operation on the same key or prefix.
    let client = require_client(&state, &connection_id, None)?;
    let _storage_guard = acquire_transfer_storage_cancellable(&client.token()).await?;
    validate_bucket_name(&bucket)?;
    // Metadata replacement is an in-place CopyObject whose CopySource is
    // strictly percent-encoded (`encode_copy_source`), so a legal key containing
    // `.` or empty segments stays addressable here. HEAD, ACL and preview accept
    // those keys; rejecting them only on update stranded objects the rest of the
    // app can read. Length, NUL and the reserved rollback namespace still apply.
    validate_deletable_key(&key, "Object key")?;
    let _mutation_guard = crate::acquire_s3_mutation_cancellable(
        vec![crate::S3MutationScope::key(&connection_id, &bucket, &key)],
        &client.token(),
    )
    .await?;
    let provider = client.provider();
    let cancel = client.token();

    // `MetadataDirective::Replace` discards every system header that is not
    // re-supplied on the request. Only content type and user metadata used to be
    // sent, so editing any metadata field silently stripped Cache-Control,
    // Content-Disposition, Content-Encoding, Content-Language, the website
    // redirect location, the storage class and the encryption settings. Read the
    // current state first and carry all of it forward.
    let mut existing = describe_source(&client, &bucket, &key, &cancel).await?;
    existing.content_type = Some(content_type.clone());
    existing.metadata = Some(metadata.clone());

    if existing.size >= MULTIPART_COPY_THRESHOLD {
        // S3's single CopyObject API is limited to 5 GiB, but an in-place
        // multipart upload may safely copy ranges from the old object until the
        // final completion atomically replaces it.
        return copy_object_multipart(
            &client, &bucket, &bucket, &key, &key, &existing, true, provider, &cancel,
        )
        .await
        .map(|_| ());
    }

    let source = encode_copy_source_with_version(&bucket, &key, existing.version_id.as_deref());
    // The server-side copy still has to move the object body through the
    // endpoint. A fixed 45s attempt timeout cuts off copies of large objects on
    // slow links, so scale it with the source size like every other copy path.
    let copy_bytes = u64::try_from(existing.size).unwrap_or(0);
    let build_request = |include_acl: bool| {
        let mut req = client
            .copy_object()
            .bucket(&bucket)
            .key(&key)
            .copy_source(&source)
            .content_type(&content_type)
            .metadata_directive(MetadataDirective::Replace);

        if let Some(etag) = existing.etag.as_deref() {
            req = req.copy_source_if_match(etag);
        }

        if let Some(value) = existing.cache_control.as_deref() {
            req = req.cache_control(value);
        }
        if let Some(value) = existing.content_disposition.as_deref() {
            req = req.content_disposition(value);
        }
        if let Some(value) = existing.content_encoding.as_deref() {
            req = req.content_encoding(value);
        }
        if let Some(value) = existing.content_language.as_deref() {
            req = req.content_language(value);
        }
        if let Some(value) = existing.website_redirect_location.as_deref() {
            req = req.website_redirect_location(value);
        }
        if let Some(value) = existing.storage_class.as_ref() {
            req = req.storage_class(value.clone());
        }
        if let Some(value) = existing.server_side_encryption.as_ref() {
            req = req.server_side_encryption(value.clone());
        }
        if let Some(value) = existing.ssekms_key_id.as_deref() {
            req = req.ssekms_key_id(value);
        }
        if let Some(value) = existing.bucket_key_enabled {
            req = req.bucket_key_enabled(value);
        }
        if include_acl {
            if let Some(acl) = existing.acl.as_ref() {
                req = req.acl(acl.clone());
            }
        }

        for (k, v) in &metadata {
            req = req.metadata(k, v);
        }
        req
    };

    let mut include_acl = existing.acl.is_some();
    loop {
        let request = build_request(include_acl)
            .customize()
            .config_override(body_attempt_timeout_override(copy_bytes))
            .send();
        let result = tokio::select! {
            _ = cancel.cancelled() => return Err(cancelled_error()),
            result = request => result,
        };
        match result {
            Ok(_) => return Ok(()),
            Err(err) => {
                let detail = format!("{:?}", err);
                if include_acl && acls_are_unavailable(&detail) {
                    include_acl = false;
                    continue;
                }
                return Err(format!(
                    "Failed to update metadata: {}",
                    redact_sensitive(&err.to_string())
                ));
            }
        }
    }
}

pub(super) const MAX_DELETE_ERROR_DETAILS: usize = 20;

#[derive(Debug, Default, serde::Serialize)]
pub(crate) struct DeleteResult {
    /// Keys for which the service accepted a delete request.
    pub(super) deleted: u32,
    /// Of `deleted`, how many became delete markers because the bucket is
    /// versioned. The previous versions remain recoverable.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub(super) delete_markers: u32,
    pub(super) failed: u32,
    pub(super) incomplete: bool,
    pub(super) errors: Vec<String>,
    /// Set when deletion semantics differ from permanent removal or could not
    /// be determined, so the UI does not silently claim an irreversible delete.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) warning: Option<String>,
}

fn is_zero(value: &u32) -> bool {
    *value == 0
}

/// Whether a key delete will create a recoverable delete marker.
///
/// `Some(true)` means versioning is enabled or suspended; `Some(false)` means
/// the bucket is unversioned; `None` means the service did not answer, so the
/// caller must not claim permanent deletion.
pub(super) async fn bucket_creates_delete_markers(
    client: &Client,
    bucket: &str,
    cancel: &CancelToken,
) -> Option<bool> {
    let request = client.get_bucket_versioning().bucket(bucket).send();
    let output = tokio::select! {
        _ = cancel.cancelled() => return None,
        result = request => result.ok()?,
    };
    match output.status() {
        Some(aws_sdk_s3::types::BucketVersioningStatus::Enabled)
        | Some(aws_sdk_s3::types::BucketVersioningStatus::Suspended) => Some(true),
        _ => Some(false),
    }
}

pub(super) fn apply_versioning_warning(result: &mut DeleteResult, versioned: Option<bool>) {
    result.warning = match versioned {
        Some(true) => Some(
            "Bucket versioning is enabled. Deleted objects are now delete markers; their previous \
             versions remain recoverable in the bucket."
                .to_string(),
        ),
        None => Some(
            "Bucket versioning could not be determined. Deletions may have created delete markers \
             instead of permanently removing object versions."
                .to_string(),
        ),
        Some(false) => None,
    };
}

pub(super) fn record_delete_error(result: &mut DeleteResult, detail: String) {
    if result.errors.len() < MAX_DELETE_ERROR_DETAILS {
        result.errors.push(detail);
    }
}

/// Turn a partial batch into an error instead of an `Ok` receipt that callers
/// can mistake for success. The counts and recorded details stay in the
/// message so the frontend can still report what was actually removed.
pub(super) fn finish_delete_result(
    result: DeleteResult,
    action: &str,
) -> Result<DeleteResult, String> {
    if !result.incomplete {
        return Ok(result);
    }
    let details = if result.errors.is_empty() {
        String::new()
    } else {
        format!(": {}", result.errors.join("; "))
    };
    Err(format!(
        "{} did not finish: {} object(s) deleted, {} failed{}",
        action, result.deleted, result.failed, details
    ))
}

#[tauri::command]
pub(crate) async fn delete_objects(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    bucket: String,
    keys: Vec<String>,
) -> Result<DeleteResult, String> {
    // Resolve the client first so a disconnect cancels the storage-gate and
    // lease waits behind a long-running operation on the same key or prefix.
    let client = require_client(&state, &connection_id, None)?;
    let _storage_guard = acquire_transfer_storage_cancellable(&client.token()).await?;
    validate_bucket_name(&bucket)?;
    // This command used to pass its keys straight to `DeleteObjects` with no
    // validation at all, so a caller could delete anything the credentials
    // reached, including live rollback backups.
    for key in &keys {
        validate_deletable_key(key, "Object key")?;
    }
    if keys.is_empty() {
        return Ok(DeleteResult::default());
    }
    let _mutation_guard = crate::acquire_s3_mutation_cancellable(
        keys.iter()
            .map(|key| crate::S3MutationScope::key(&connection_id, &bucket, key))
            .collect(),
        &client.token(),
    )
    .await?;
    let cancel = client.token();

    let mut result = DeleteResult::default();
    let versioned = bucket_creates_delete_markers(&client, &bucket, &cancel).await;
    apply_versioning_warning(&mut result, versioned);
    for chunk in keys.chunks(1000) {
        let objects = chunk
            .iter()
            .map(|k| {
                ObjectIdentifier::builder()
                    .key(k)
                    .build()
                    .map_err(|e| format!("Invalid key after deleting {}: {}", result.deleted, e))
            })
            .collect::<Result<Vec<ObjectIdentifier>, _>>();
        let objects = match objects {
            Ok(objects) => objects,
            Err(err) => {
                result.incomplete = true;
                record_delete_error(&mut result, err);
                break;
            }
        };

        let delete = match Delete::builder()
            .set_objects(Some(objects))
            .quiet(true)
            .build()
        {
            Ok(delete) => delete,
            Err(err) => {
                result.incomplete = true;
                let confirmed = result.deleted;
                record_delete_error(
                    &mut result,
                    format!("Delete build error after deleting {}: {}", confirmed, err),
                );
                break;
            }
        };

        let delete_request = client
            .delete_objects()
            .bucket(&bucket)
            .delete(delete)
            .send();
        let delete_result = tokio::select! {
            _ = cancel.cancelled() => {
                result.incomplete = true;
                record_delete_error(&mut result, cancelled_error());
                break;
            }
            result = delete_request => result,
        };
        let output = match delete_result {
            Ok(output) => output,
            Err(err) => {
                result.incomplete = true;
                let confirmed = result.deleted;
                record_delete_error(
                    &mut result,
                    format!(
                        "Batch delete response failed after {} confirmed deletion(s): {}",
                        confirmed, err
                    ),
                );
                break;
            }
        };

        let errors = output.errors();
        if !errors.is_empty() {
            // A transport-level 200 with per-key failures is still a failed
            // delete. Without this flag `finish_delete_result` returned Ok and
            // the UI reported success for keys that were never removed.
            result.incomplete = true;
        }
        result.failed = result.failed.saturating_add(errors.len() as u32);
        let accepted = chunk.len().saturating_sub(errors.len()) as u32;
        result.deleted = result.deleted.saturating_add(accepted);
        if versioned == Some(true) {
            result.delete_markers = result.delete_markers.saturating_add(accepted);
        }
        for err in errors {
            record_delete_error(
                &mut result,
                format!(
                    "{}: {}",
                    err.key().unwrap_or("?"),
                    err.message().unwrap_or("unknown error")
                ),
            );
        }
    }

    finish_delete_result(result, "Delete")
}

#[tauri::command]
pub(crate) async fn get_object_acl(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    bucket: String,
    key: String,
) -> Result<AclResponse, String> {
    validate_bucket_name(&bucket)?;
    validate_readable_key(&key, "Object key")?;
    let client = require_client(&state, &connection_id, None)?;
    let cancel = client.token();

    let request = client.get_object_acl().bucket(&bucket).key(&key).send();
    let output = tokio::select! {
        _ = cancel.cancelled() => return Err(cancelled_error()),
        result = request => result,
    }
    .map_err(|e| format!("Failed to get ACL: {}", redact_sensitive(&e.to_string())))?;

    let owner = output
        .owner()
        .and_then(|o| o.display_name())
        .unwrap_or("")
        .to_string();

    let grants = output
        .grants()
        .iter()
        .map(|g| {
            let grantee = g
                .grantee()
                .map(|gr| {
                    gr.display_name()
                        .or(gr.uri())
                        .or(gr.id())
                        .unwrap_or("Unknown")
                        .to_string()
                })
                .unwrap_or_default();
            let permission = g
                .permission()
                .map(|p| p.as_str().to_string())
                .unwrap_or_default();
            AclGrant {
                grantee,
                permission,
            }
        })
        .collect();

    Ok(AclResponse { owner, grants })
}

#[tauri::command]
pub(crate) async fn set_object_acl(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    bucket: String,
    key: String,
    visibility: String,
) -> Result<(), String> {
    // Resolve the client first so a disconnect cancels the storage-gate and
    // lease waits behind a long-running operation on the same key or prefix.
    let client = require_client(&state, &connection_id, None)?;
    let _storage_guard = acquire_transfer_storage_cancellable(&client.token()).await?;
    validate_bucket_name(&bucket)?;
    validate_mutating_key(&key, "Object key")?;
    let _mutation_guard = crate::acquire_s3_mutation_cancellable(
        vec![crate::S3MutationScope::key(&connection_id, &bucket, &key)],
        &client.token(),
    )
    .await?;
    let cancel = client.token();

    let acl = match visibility.trim().to_ascii_lowercase().as_str() {
        "private" => ObjectCannedAcl::Private,
        "public-read" => ObjectCannedAcl::PublicRead,
        other => return Err(format!("Unsupported ACL visibility: {}", other)),
    };

    // A canned ACL replaces the entire grant set. Refuse when the current ACL
    // carries a grant that neither Private nor PublicRead represents, otherwise
    // choosing one silently deletes a collaborator/authenticated grant.
    let current = get_object_acl_output(&client, &bucket, &key, None).await?;
    if let Some(output) = current.as_ref() {
        let owner_id = output
            .owner()
            .and_then(|owner| owner.id())
            .unwrap_or_default();
        let mut unsupported = Vec::new();
        for grant in output.grants() {
            let permission = grant
                .permission()
                .map(|value| value.as_str())
                .unwrap_or_default();
            let grantee = grant.grantee();
            let grantee_id = grantee.and_then(|value| value.id()).unwrap_or_default();
            let uri = grantee
                .and_then(|value| value.uri())
                .unwrap_or_default()
                .to_ascii_lowercase();
            let owner_full_control =
                grantee_id == owner_id && permission.eq_ignore_ascii_case("FULL_CONTROL");
            let public_read = uri.ends_with("/allusers") && permission.eq_ignore_ascii_case("READ");
            let represented = match acl {
                ObjectCannedAcl::Private => owner_full_control,
                ObjectCannedAcl::PublicRead => owner_full_control || public_read,
                _ => false,
            };
            if !represented {
                let label = if grantee_id.is_empty() {
                    uri
                } else {
                    grantee_id.to_string()
                };
                unsupported.push(format!("{} {}", permission, label));
            }
        }
        if !unsupported.is_empty() {
            return Err(format!(
                "Refusing to set '{}' on '{}': the current ACL has grants that this canned ACL \
                 would silently remove ({}). Apply those grants with an ACL tool first, or keep \
                 the existing permissions.",
                visibility.trim(),
                key,
                unsupported.join(", ")
            ));
        }
    }

    let request = client
        .put_object_acl()
        .bucket(&bucket)
        .key(&key)
        .acl(acl)
        .send();
    tokio::select! {
        _ = cancel.cancelled() => Err(cancelled_error()),
        result = request => result
            .map(|_| ())
            .map_err(|e| format!("Failed to update ACL: {}", redact_sensitive(&e.to_string()))),
    }
}

pub(super) const FOLDER_MARKER_NONCE_KEY: &str = "s3-sidekick-folder-nonce";

fn folder_marker_nonce() -> String {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let sequence = ROLLBACK_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    format!("{}-{}-{}", std::process::id(), timestamp, sequence)
}

#[tauri::command]
pub(crate) async fn create_folder(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    bucket: String,
    key: String,
    overwrite: Option<bool>,
) -> Result<(), String> {
    // Resolve the client first so a disconnect cancels the storage-gate and
    // lease waits behind a long-running operation on the same key or prefix.
    let client = require_client(&state, &connection_id, None)?;
    let _storage_guard = acquire_transfer_storage_cancellable(&client.token()).await?;
    validate_bucket_name(&bucket)?;
    validate_mutating_key(&key, "Object key")?;
    if key.contains("//") {
        return Err("Object key must not contain consecutive slashes".to_string());
    }

    let folder_key = if key.ends_with('/') {
        key
    } else {
        format!("{}/", key)
    };
    // Validate the derived marker, not just the caller's key. A key such as
    // `.s3-sidekick-rollback` passes the key check but becomes the reserved
    // rollback namespace marker once `/` is appended.
    validate_mutating_folder_prefix(&folder_key, "Folder key")?;
    let _mutation_guard = crate::acquire_s3_mutation_cancellable(
        vec![crate::S3MutationScope::key(
            &connection_id,
            &bucket,
            &folder_key,
        )],
        &client.token(),
    )
    .await?;
    let provider = client.provider();
    let cancel = client.token();
    let overwrite = overwrite.unwrap_or(false);
    let marker_nonce = folder_marker_nonce();

    // Inspect the destination before writing when the principal is allowed to.
    // A PutObject-only principal cannot HEAD, and making that permission failure
    // abort folder creation prevented the exact write it was authorized to do.
    // In that case the conditional write below is the only (and sufficient)
    // guard: it commits only if the destination is still absent.
    let head_request = client.head_object().bucket(&bucket).key(&folder_key).send();
    let head = tokio::select! {
        _ = cancel.cancelled() => return Err(cancelled_error()),
        result = head_request => result,
    };
    let mut existing_etag: Option<String> = None;
    let mut destination_absent = false;
    match head {
        Ok(head) => {
            let length = head.content_length().unwrap_or(-1);
            if length != 0 {
                return Err(format!(
                    "Destination '{}' already exists and is not an empty folder marker ({} bytes). Refusing to replace its contents.",
                    folder_key, length
                ));
            }
            if !overwrite {
                return Err(destination_conflict_error(&folder_key));
            }
            existing_etag = head.e_tag().map(str::to_string).filter(|v| !v.is_empty());
        }
        Err(err) if is_not_found(&err) => destination_absent = true,
        Err(err) if is_access_denied(&err) => {
            // No HeadObject permission: fall through to a conditional PutObject.
        }
        Err(err) => {
            return Err(format!(
                "Failed to check folder destination '{}': {}",
                folder_key, err
            ));
        }
    }

    // A folder marker is a zero-byte PutObject like any other write. Keep it
    // conditional in every mode the provider supports: create-only for new
    // folders, `If-Match` against the inspected marker when overwriting, and
    // `If-None-Match: *` if the destination was absent at HEAD so a concurrently
    // appearing marker is never blindly clobbered.
    let provider_supports_put_guard = CreateOnlyCapabilities::for_provider(provider).put_object;
    if !overwrite {
        require_put_create_only_support(provider, &folder_key)?;
    }

    let mut request = client
        .put_object()
        .bucket(&bucket)
        .key(&folder_key)
        .metadata(FOLDER_MARKER_NONCE_KEY, &marker_nonce)
        .body(aws_sdk_s3::primitives::ByteStream::from_static(b""));
    let mut used_condition = false;
    if !overwrite {
        request = apply_put_create_only_guard(request, provider, &folder_key)?;
        used_condition = true;
    } else if let Some(etag) = existing_etag.as_deref() {
        if provider_supports_put_guard {
            request = request.if_match(etag);
            used_condition = true;
        }
    } else if destination_absent && provider_supports_put_guard {
        request = request.if_none_match(CREATE_ONLY_IF_NONE_MATCH);
        used_condition = true;
    }
    let send = request.send();
    let result = tokio::select! {
        _ = cancel.cancelled() => return Err(cancelled_error()),
        result = send => result,
    };
    let err = match result {
        Ok(_) => return Ok(()),
        Err(err) => err,
    };
    if used_condition && is_destination_occupied(&err) {
        // A retried conditional request can meet the zero-byte marker it just
        // wrote. Accept that only when the marker still carries this request's
        // nonce; an identical marker from another client is not our write.
        let head = client.head_object().bucket(&bucket).key(&folder_key).send();
        let marker_is_own_write = tokio::select! {
            _ = cancel.cancelled() => return Err(cancelled_error()),
            result = head => matches!(result, Ok(ref head)
                if head.content_length() == Some(0)
                    && head
                        .metadata()
                        .and_then(|metadata| metadata.get(FOLDER_MARKER_NONCE_KEY))
                        .map(String::as_str)
                        == Some(marker_nonce.as_str())),
        };
        if marker_is_own_write {
            return Ok(());
        }
    }
    if !overwrite && (is_destination_occupied(&err) || is_concurrent_write_conflict(&err)) {
        return Err(map_create_only_write_error(
            &folder_key,
            &err,
            overwrite,
            "create folder",
        ));
    }
    Err(format!(
        "Failed to create folder: {}",
        redact_sensitive(&err.to_string())
    ))
}

#[tauri::command]
pub(crate) fn build_object_url(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    bucket: String,
    key: String,
) -> Result<String, String> {
    validate_bucket_name(&bucket)?;
    validate_readable_key(&key, "Object key")?;
    if key_has_unsafe_url_segments(&key) {
        return Err(
            "Object keys containing '.' or '..' segments, a leading slash, or an empty interior \
             segment cannot be copied as browser URLs because browsers and proxies normalize \
             them. Use Download or Preview in S3 Sidekick instead."
                .to_string(),
        );
    }
    let endpoint = require_endpoint(&state, &connection_id)?;
    let base = endpoint.trim_end_matches('/');
    let encoded_bucket = urlencoding::encode(&bucket);
    let encoded_key = key
        .split('/')
        .map(encode_object_url_segment)
        .collect::<Vec<_>>()
        .join("/");
    Ok(format!("{}/{}/{}", base, encoded_bucket, encoded_key))
}

#[tauri::command]
pub(crate) async fn generate_presigned_url(
    state: tauri::State<'_, AppState>,
    connection_id: String,
    bucket: String,
    key: String,
    expires_in_secs: u64,
) -> Result<String, String> {
    validate_bucket_name(&bucket)?;
    validate_readable_key(&key, "Object key")?;
    if key_has_unsafe_url_segments(&key) {
        return Err(
            "Object keys containing '.' or '..' segments, a leading slash, or an empty interior \
             segment cannot be shared as presigned URLs because browsers normalize those path \
             segments and break the signature. Use Download or Preview in S3 Sidekick instead."
                .to_string(),
        );
    }
    if !(60..=604800).contains(&expires_in_secs) {
        return Err("Expiration must be between 60 and 604800 seconds".to_string());
    }
    let client = require_client(&state, &connection_id, None)?;
    let cancel = client.token();

    let presigning_config =
        aws_sdk_s3::presigning::PresigningConfig::expires_in(Duration::from_secs(expires_in_secs))
            .map_err(|e| format!("Invalid expiration: {}", e))?;

    let request = client
        .get_object()
        .bucket(&bucket)
        .key(&key)
        .presigned(presigning_config);
    let presigned = tokio::select! {
        _ = cancel.cancelled() => return Err(cancelled_error()),
        result = request => result,
    }
    .map_err(|e| {
        format!(
            "Failed to generate presigned URL: {}",
            redact_sensitive(&e.to_string())
        )
    })?;

    Ok(presigned.uri().to_string())
}
