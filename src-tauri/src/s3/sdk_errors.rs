//! SDK error formatting and retry classification.

use super::*;

const SECRET_MARKERS: &[&str] = &[
    "X-Amz-Security-Token",
    "X-Amz-Credential",
    "X-Amz-Signature",
    "AWSAccessKeyId",
    "SignatureProvided",
    "StringToSignBytes",
    "StringToSign",
    "CanonicalRequestBytes",
    "CanonicalRequest",
    "SecretAccessKey",
    "secret_access_key",
    "SessionToken",
    "session_token",
    "secret_key",
    "access_key",
    "Authorization",
    "Signature",
    "password",
];

/// Signing material that spans spaces and line breaks (a canonical request is
/// several lines; a string-to-sign has spaces). Unquoted values of these
/// markers run to a line break, quote, tag, brace, or bracket, so the value
/// does not stop at the first space.
const BULK_SECRET_MARKERS: &[&str] = &[
    "StringToSignBytes",
    "StringToSign",
    "CanonicalRequestBytes",
    "CanonicalRequest",
];

/// Redact credentials from a diagnostic string before it reaches stderr.
///
/// S3 and the AWS SDK can echo presigned URLs, authorization headers, or
/// request payloads in error text. Keep the diagnostic shape (status, error
/// code, message) while replacing anything that looks like a credential value.
pub(super) fn redact_sensitive(input: &str) -> String {
    let mut redacted = input.to_string();
    for marker in SECRET_MARKERS {
        redacted = redact_marker(&redacted, marker);
    }
    redacted
}

/// Cap a pre-redacted service body for stderr diagnostics.
///
/// The body is written once per failed request; an unbounded XML `Debug`
/// payload (or a provider echoing a large request) can flood a terminal or a
/// CI log. 4,000 characters keeps the error code, message, and request id
/// while bounding the line (M11).
const MAX_DIAGNOSTIC_BODY_CHARS: usize = 4_000;

/// Redact first, then bound. Bounding before redaction could cut a credential
/// element in half and leave its secret prefix in the window.
fn diagnostic_body(body: &str) -> String {
    let body = redact_sensitive(body);
    let total = body.chars().count();
    if total <= MAX_DIAGNOSTIC_BODY_CHARS {
        return body;
    }
    let mut truncated: String = body.chars().take(MAX_DIAGNOSTIC_BODY_CHARS).collect();
    truncated.push_str(&format!(
        "… [truncated {} of {} characters]",
        total - MAX_DIAGNOSTIC_BODY_CHARS,
        total
    ));
    truncated
}

fn redact_marker(input: &str, marker: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let needle = marker.to_ascii_lowercase();
    let bytes = input.as_bytes();
    let authorization = marker.eq_ignore_ascii_case("Authorization");
    let bulk = BULK_SECRET_MARKERS
        .iter()
        .any(|bulk_marker| bulk_marker.eq_ignore_ascii_case(marker));
    let mut output = String::with_capacity(input.len());
    let mut cursor = 0;

    while let Some(offset) = lower[cursor..].find(&needle) {
        let marker_start = cursor + offset;
        let marker_end = marker_start + marker.len();

        // XML element form: <Marker>value</Marker>. The value runs to the
        // closing tag, or to the next tag when the closing tag is missing, so
        // a multi-line canonical request is redacted in full.
        if marker_start > 0
            && bytes[marker_start - 1] == b'<'
            && bytes.get(marker_end) == Some(&b'>')
        {
            let value_start = marker_end + 1;
            let value_end = match lower[value_start..].find(&format!("</{needle}>")) {
                Some(close) => value_start + close,
                None => input[value_start..]
                    .find('<')
                    .map_or(input.len(), |next| value_start + next),
            };
            output.push_str(&input[cursor..value_start]);
            if value_end > value_start {
                output.push_str("[REDACTED]");
            }
            cursor = value_end;
            continue;
        }

        let mut separator = marker_end;
        while separator < bytes.len() && matches!(bytes[separator], b' ' | b'\t' | b'"' | b'\'') {
            separator += 1;
        }
        if separator >= bytes.len() || !matches!(bytes[separator], b':' | b'=') {
            output.push_str(&input[cursor..marker_end]);
            cursor = marker_end;
            continue;
        }

        let mut value_start = separator + 1;
        while value_start < bytes.len() && matches!(bytes[value_start], b' ' | b'\t') {
            value_start += 1;
        }
        if value_start < bytes.len() && matches!(bytes[value_start], b'"' | b'\'') {
            value_start += 1;
        }

        let mut value_end = value_start;
        while value_end < bytes.len() {
            let byte = bytes[value_end];
            if authorization {
                if byte == b'\r' || byte == b'\n' {
                    break;
                }
            } else if bulk {
                if matches!(byte, b'\r' | b'\n' | b'<' | b'"' | b'\'' | b'}' | b']') {
                    break;
                }
            } else if matches!(
                byte,
                b'&' | b' ' | b'\t' | b'"' | b'\'' | b',' | b'}' | b']' | b'\r' | b'\n'
            ) {
                break;
            }
            value_end += 1;
        }

        output.push_str(&input[cursor..value_start]);
        if value_end > value_start {
            output.push_str("[REDACTED]");
        }
        cursor = value_end;
    }

    output.push_str(&input[cursor..]);
    output
}

pub(super) fn format_sdk_error<E: std::fmt::Debug>(
    prefix: &str,
    err: &aws_sdk_s3::error::SdkError<E>,
) -> String {
    use aws_sdk_s3::error::SdkError;
    match err {
        SdkError::ServiceError(ctx) => {
            let raw = ctx.raw();
            let status = raw.status().as_u16();
            let raw_body = String::from_utf8_lossy(raw.body().bytes().unwrap_or(&[]));
            let body = redact_sensitive(&raw_body);
            // Service bodies can embed multi-kilobyte XML Debug payloads. The
            // user-facing message keeps status plus a short excerpt; stderr
            // gets a bounded redacted body so one failing request cannot flood
            // a terminal or a CI log (M11).
            let mut excerpt: String = body.chars().take(200).collect();
            if body.chars().count() > 200 {
                excerpt.push('…');
            }
            eprintln!(
                "S3 {} (HTTP {}): service body: {}",
                prefix,
                status,
                diagnostic_body(&raw_body)
            );
            let mut message = format!("{} (HTTP {}): {}", prefix, status, excerpt);
            // Wrong-region buckets answer 301/307 with the authoritative
            // region in a header; surface it so the user can correct the
            // connection instead of staring at an opaque redirect.
            if status == 301 || status == 307 {
                if let Some(region) = raw.headers().get("x-amz-bucket-region") {
                    message.push_str(&format!(
                        " Bucket is in region '{}'; reconnect with that region.",
                        region
                    ));
                }
            }
            message
        }
        SdkError::DispatchFailure(err) => {
            let raw = format!("{:?}", err);
            eprintln!(
                "S3 {} (dispatch): full error: {}",
                prefix,
                diagnostic_body(&raw)
            );
            let detail = redact_sensitive(&raw);
            let mut excerpt = detail.chars().take(200).collect::<String>();
            if detail.chars().count() > 200 {
                excerpt.push('…');
            }
            format!("{} (dispatch): {}", prefix, excerpt)
        }
        other => {
            let raw = format!("{:?}", other);
            eprintln!("S3 {}: full error: {}", prefix, diagnostic_body(&raw));
            let detail = redact_sensitive(&raw);
            let mut excerpt = detail.chars().take(200).collect::<String>();
            if detail.chars().count() > 200 {
                excerpt.push('…');
            }
            format!("{}: {}", prefix, excerpt)
        }
    }
}

/// True only when the service explicitly answered 403 for this request.
pub(super) fn is_access_denied<E: std::fmt::Debug>(err: &aws_sdk_s3::error::SdkError<E>) -> bool {
    use aws_sdk_s3::error::SdkError;
    matches!(err, SdkError::ServiceError(ctx) if ctx.raw().status().as_u16() == 403)
}

/// True when CompleteMultipartUpload reports that the upload ID no longer
/// exists. That can mean an earlier completion attempt committed after its
/// response was lost.
/// True only when the service explicitly says the *key* is gone.
///
/// The shared `is_not_found` helper accepts any 404, including `NoSuchBucket`
/// and unknown provider bodies. Treating those as "source already deleted"
/// would report a completed move while the bucket itself is missing.
pub(super) fn is_no_such_key<E: std::fmt::Debug>(err: &aws_sdk_s3::error::SdkError<E>) -> bool {
    use aws_sdk_s3::error::SdkError;
    let SdkError::ServiceError(ctx) = err else {
        return false;
    };
    if ctx.raw().status().as_u16() != 404 {
        return false;
    }
    let body =
        String::from_utf8_lossy(ctx.raw().body().bytes().unwrap_or(&[])).to_ascii_lowercase();
    body.contains("nosuchkey")
}

pub(super) fn is_no_such_upload<E: std::fmt::Debug>(err: &aws_sdk_s3::error::SdkError<E>) -> bool {
    use aws_sdk_s3::error::SdkError;
    let SdkError::ServiceError(ctx) = err else {
        return false;
    };
    if ctx.raw().status().as_u16() != 404 {
        return false;
    }
    let body =
        String::from_utf8_lossy(ctx.raw().body().bytes().unwrap_or(&[])).to_ascii_lowercase();
    body.contains("nosuchupload")
}

/// Completion errors whose outcome is genuinely unknown: a timeout or transport
/// failure may have delivered the request, and a 5xx can follow a committed
/// write. Aborting after one of these can delete a live completion.
pub(super) fn completion_outcome_is_ambiguous<E: std::fmt::Debug>(
    err: &aws_sdk_s3::error::SdkError<E>,
) -> bool {
    use aws_sdk_s3::error::SdkError;
    match err {
        SdkError::TimeoutError(_) | SdkError::DispatchFailure(_) => true,
        SdkError::ServiceError(ctx) => {
            let status = ctx.raw().status().as_u16();
            status == 200 || status == 408 || status >= 500
        }
        _ => false,
    }
}

pub(super) fn structured_transfer_sdk_error<E: std::fmt::Debug>(
    prefix: &str,
    err: &aws_sdk_s3::error::SdkError<E>,
    default_code: &str,
    default_retryable: bool,
) -> String {
    use aws_sdk_s3::error::SdkError;
    let message = format_sdk_error(prefix, err);
    match err {
        SdkError::ServiceError(ctx) => {
            let status = ctx.raw().status().as_u16();
            // Only 408/425/429 and 5xx can be fixed by re-sending the same
            // request. Every other 4xx is deterministic for this request; a
            // retry just burns bandwidth before the same answer.
            let retryable = status == 408 || status == 425 || status == 429 || status >= 500;
            let code = match status {
                400 => "bad_request",
                403 => "forbidden",
                404 => "not_found",
                408 => "timeout",
                412 => "precondition_failed",
                425 => "too_early",
                429 => "throttled",
                500..=599 => "server",
                _ => default_code,
            };
            encode_transfer_error(code, retryable, Some(status), message)
        }
        SdkError::DispatchFailure(_) => encode_transfer_error("network", true, None, message),
        _ => encode_transfer_error(default_code, default_retryable, None, message),
    }
}

/// CompleteMultipartUpload can fail with HTTP 200 plus an embedded error body,
/// and AWS documents such completions as possibly still in progress. Retrying
/// the same completed-part list is safe; aborting a live completion is not.
/// CompleteMultipartUpload can fail with HTTP 200 plus an embedded error body,
/// and AWS documents such completions as possibly still in progress. Retrying
/// the same completed-part list is safe; aborting a live completion is not.
pub(super) fn complete_upload_error_is_retryable<E: std::fmt::Debug>(
    err: &aws_sdk_s3::error::SdkError<E>,
) -> bool {
    use aws_sdk_s3::error::SdkError;
    match err {
        SdkError::ServiceError(ctx) => {
            let status = ctx.raw().status().as_u16();
            status == 200 || status == 408 || status == 425 || status == 429 || status >= 500
        }
        SdkError::DispatchFailure(_) | SdkError::TimeoutError(_) => true,
        _ => false,
    }
}

/// Retry only failures a later attempt can fix. A 400/403/404 part failure is
/// deterministic; re-sending the part just burns bandwidth before the same
/// error surfaces.
pub(super) fn upload_part_error_is_retryable<E: std::fmt::Debug>(
    err: &aws_sdk_s3::error::SdkError<E>,
) -> bool {
    use aws_sdk_s3::error::SdkError;
    match err {
        SdkError::ServiceError(ctx) => {
            let status = ctx.raw().status().as_u16();
            status == 408 || status == 425 || status == 429 || status >= 500
        }
        SdkError::DispatchFailure(_) | SdkError::TimeoutError(_) => true,
        _ => false,
    }
}

pub(super) fn generation_pinned_download_error<E: std::fmt::Debug>(
    prefix: &str,
    err: &aws_sdk_s3::error::SdkError<E>,
) -> String {
    use aws_sdk_s3::error::SdkError;
    if let SdkError::ServiceError(ctx) = err {
        let status = ctx.raw().status().as_u16();
        if status == 404 || status == 412 {
            return encode_transfer_error(
                "stale_object",
                false,
                Some(status),
                format!(
                    "{}: the object changed or its recorded version disappeared during download.",
                    prefix
                ),
            );
        }
    }
    structured_transfer_sdk_error(prefix, err, "download_range", true)
}

/// Recognise a provider saying that object ACLs do not exist here.
///
/// Buckets configured with `BucketOwnerEnforced` — the default for new S3
/// buckets — reject every canned ACL, `private` included, and several
/// S3-compatible providers never implemented the ACL APIs at all. In those cases
/// there is no ACL to carry across, so omitting one preserves the source exactly
/// rather than silently changing permissions. Any other failure still fails
/// closed, because then an ACL may exist and simply could not be read or applied.
pub(super) fn feature_is_unimplemented(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("notimplemented") || lower.contains("not implemented")
}

pub(super) fn acls_are_unavailable(message: &str) -> bool {
    feature_is_unimplemented(message)
        || message
            .to_ascii_lowercase()
            .contains("accesscontrollistnotsupported")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_presigned_query_credentials() {
        let input = "GET https://bucket.s3.amazonaws.com/key?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAEXAMPLE%2F20261023&X-Amz-Signature=deadbeef&X-Amz-Security-Token=session-token";
        let redacted = redact_sensitive(input);

        assert!(
            redacted.contains("X-Amz-Algorithm=AWS4-HMAC-SHA256"),
            "{redacted}"
        );
        assert!(!redacted.contains("AKIAEXAMPLE"), "{redacted}");
        assert!(!redacted.contains("deadbeef"), "{redacted}");
        assert!(!redacted.contains("session-token"), "{redacted}");
        assert!(
            redacted.contains("X-Amz-Signature=[REDACTED]"),
            "{redacted}"
        );
    }

    #[test]
    fn redacts_authorization_headers() {
        let input =
            "request failed\r\nAuthorization: AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/20261023/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=deadbeef\r\nx-amz-request-id: request-123";
        let redacted = redact_sensitive(input);

        assert!(!redacted.contains("AKIAEXAMPLE"), "{redacted}");
        assert!(!redacted.contains("deadbeef"), "{redacted}");
        assert!(
            redacted.contains("x-amz-request-id: request-123"),
            "{redacted}"
        );
    }

    #[test]
    fn bounds_the_diagnostic_body_written_to_stderr() {
        let short = "Access Denied: no such key";
        assert_eq!(diagnostic_body(short), short);

        let exact = "x".repeat(MAX_DIAGNOSTIC_BODY_CHARS);
        assert_eq!(diagnostic_body(&exact), exact);

        let long = format!("{}TAIL", "é".repeat(MAX_DIAGNOSTIC_BODY_CHARS + 10));
        let bounded = diagnostic_body(&long);
        assert_eq!(
            bounded.chars().filter(|c| *c == 'é').count(),
            MAX_DIAGNOSTIC_BODY_CHARS
        );
        assert!(!bounded.contains("TAIL"), "the tail must be truncated");
        assert!(
            bounded.contains("truncated 14 of 4014 characters"),
            "{bounded}"
        );
    }

    #[test]
    fn redacts_json_style_secret_fields() {
        let input = r#"{"access_key":"AKIAEXAMPLE","secret_key":"super-secret-value","session_token":"session-token","message":"Access Denied"}"#;
        let redacted = redact_sensitive(input);

        assert!(!redacted.contains("AKIAEXAMPLE"), "{redacted}");
        assert!(!redacted.contains("super-secret-value"), "{redacted}");
        assert!(!redacted.contains("session-token"), "{redacted}");
        assert!(redacted.contains("Access Denied"), "{redacted}");
    }

    #[test]
    fn redacts_xml_credential_elements() {
        let input = "<Error><Code>SignatureDoesNotMatch</Code><AWSAccessKeyId>AKIAEXAMPLE</AWSAccessKeyId><SignatureProvided>deadbeef</SignatureProvided><StringToSign>AWS4-HMAC-SHA256\n20261023T000000Z\nSTRINGSCOPE</StringToSign><StringToSignBytes>535452494e47</StringToSignBytes><CanonicalRequest>GET\n/bucket/key\nCANONICALBODY</CanonicalRequest><CanonicalRequestBytes>43414e4f</CanonicalRequestBytes><SessionToken>session-token</SessionToken><RequestId>req-123</RequestId></Error>";
        let redacted = redact_sensitive(input);

        for secret in [
            "AKIAEXAMPLE",
            "deadbeef",
            "STRINGSCOPE",
            "535452494e47",
            "CANONICALBODY",
            "43414e4f",
            "session-token",
        ] {
            assert!(!redacted.contains(secret), "{secret} leaked: {redacted}");
        }
        assert!(
            redacted.contains("<Code>SignatureDoesNotMatch</Code>"),
            "{redacted}"
        );
        assert!(
            redacted.contains("<RequestId>req-123</RequestId>"),
            "{redacted}"
        );
        assert!(
            redacted.contains("<AWSAccessKeyId>[REDACTED]</AWSAccessKeyId>"),
            "{redacted}"
        );
        assert!(
            redacted.contains("<SignatureProvided>[REDACTED]</SignatureProvided>"),
            "{redacted}"
        );
    }

    #[test]
    fn redacts_key_value_credential_forms() {
        let input = "SignatureProvided=deadbeef1 AWSAccessKeyId: AKIAEXAMPLE2 StringToSign=AWS4-HMAC-SHA256 STRINGSCOPE3\nCanonicalRequest: GET /key CANONICALBODY4\nCanonicalRequestBytes=43414e4f5\nrequest-id: keep-me";
        let redacted = redact_sensitive(input);

        for secret in [
            "deadbeef1",
            "AKIAEXAMPLE2",
            "STRINGSCOPE3",
            "CANONICALBODY4",
            "43414e4f5",
        ] {
            assert!(!redacted.contains(secret), "{secret} leaked: {redacted}");
        }
        assert!(redacted.contains("StringToSign=[REDACTED]\n"), "{redacted}");
        assert!(
            redacted.contains("CanonicalRequest: [REDACTED]\n"),
            "{redacted}"
        );
        assert!(redacted.contains("request-id: keep-me"), "{redacted}");
    }

    #[test]
    fn redacts_json_credential_fields_including_multiline_signing_strings() {
        let input = r#"{"AWSAccessKeyId":"AKIAEXAMPLE","SignatureProvided":"deadbeef","StringToSign":"AWS4-HMAC-SHA256\n20261023T000000Z\nSTRINGSCOPE","CanonicalRequest":"GET\n/bucket/key\nCANONICALBODY","SessionToken":"session-token","Message":"Access Denied"}"#;
        let redacted = redact_sensitive(input);

        for secret in [
            "AKIAEXAMPLE",
            "deadbeef",
            "STRINGSCOPE",
            "CANONICALBODY",
            "session-token",
        ] {
            assert!(!redacted.contains(secret), "{secret} leaked: {redacted}");
        }
        assert!(
            redacted.contains(r#""SignatureProvided":"[REDACTED]""#),
            "{redacted}"
        );
        assert!(
            redacted.contains(r#""Message":"Access Denied""#),
            "{redacted}"
        );
    }

    #[test]
    fn diagnostic_body_redacts_a_signature_element_that_crosses_the_cut() {
        // The element opens 30 characters before the bound, so the first 11
        // characters of its secret value sit inside the bounded window.
        let prefix = "x".repeat(MAX_DIAGNOSTIC_BODY_CHARS - 30);
        let body = format!(
            "{prefix}<SignatureProvided>SECRETSIGNATUREVALUE</SignatureProvided>{}",
            "tail".repeat(50)
        );
        let bounded = diagnostic_body(&body);

        assert!(!bounded.contains("SECRET"), "{bounded}");
        assert!(bounded.contains("[truncated"), "{bounded}");
    }

    #[test]
    fn create_only_error_text_redacts_sdk_debug_output() {
        // A transport error whose source text echoes a signing string.
        let err: aws_sdk_s3::error::SdkError<()> = aws_sdk_s3::error::SdkError::timeout_error(
            std::io::Error::other("StringToSign=AWS4-HMAC-SHA256 SECRETHASHVALUE"),
        );

        for overwrite in [true, false] {
            let message = super::super::create_only::map_create_only_write_error(
                "photos/a.txt",
                &err,
                overwrite,
                "copy",
            );
            assert!(!message.contains("SECRETHASHVALUE"), "{message}");
            assert!(
                message.contains("Failed to copy 'photos/a.txt'"),
                "{message}"
            );
        }
    }
}
