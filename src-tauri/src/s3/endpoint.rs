//! Endpoint parsing, region inference and listing key decoding.

use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock};

use aws_sdk_s3::types::EncodingType;
use aws_smithy_runtime_api::client::dns::{DnsFuture, ResolveDns, ResolveDnsError};

#[derive(serde::Serialize)]
pub(crate) struct PreviewResponse {
    pub(crate) content_type: String,
    pub(crate) data: String,
    pub(crate) is_text: bool,
    pub(crate) truncated: bool,
    pub(crate) total_size: i64,
}

pub(crate) fn is_text_content_type(ct: &str) -> bool {
    let media_type = ct
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    media_type.starts_with("text/")
        || media_type == "application/json"
        || media_type == "application/xml"
        || media_type == "application/javascript"
        || media_type == "image/svg+xml"
        || media_type == "application/x-yaml"
        || media_type == "application/toml"
}

pub(super) fn encode_copy_source(bucket: &str, key: &str) -> String {
    let encoded_bucket = urlencoding::encode(bucket);
    let encoded_key = if super::key_has_unsafe_url_segments(key) {
        // `bucket/key` is a path. Leaving a `..` segment or a `//` empty
        // segment raw lets an endpoint or proxy normalize it into a different
        // key. Encode the whole key, including its separators, so the server
        // decodes exactly the literal key and never sees a dot/empty path
        // segment. Ordinary keys keep readable slash separators.
        encode_copy_source_key_strict(key)
    } else {
        key.split('/')
            .map(|segment| urlencoding::encode(segment).to_string())
            .collect::<Vec<_>>()
            .join("/")
    };
    format!("{}/{}", encoded_bucket, encoded_key)
}

fn encode_copy_source_key_strict(key: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut encoded = String::with_capacity(key.len() * 3);
    for byte in key.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'~') {
            encoded.push(byte as char);
        } else {
            encoded.push('%');
            encoded.push(HEX[(byte >> 4) as usize] as char);
            encoded.push(HEX[(byte & 0x0f) as usize] as char);
        }
    }
    encoded
}

pub(super) fn parse_endpoint_host(endpoint: &str) -> Option<String> {
    let trimmed = endpoint.trim();
    if trimmed.is_empty() {
        return None;
    }

    let after_scheme = match trimmed.split_once("://") {
        Some((_, rest)) => rest,
        None => trimmed,
    };
    let authority_end = after_scheme
        .find(['/', '?', '#'])
        .unwrap_or(after_scheme.len());
    let authority = after_scheme[..authority_end].trim();
    if authority.is_empty() {
        return None;
    }

    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    // Bracketed IPv6 literals (`http://[::1]:9000`) are valid endpoint hosts;
    // strip the brackets instead of refusing to parse them.
    let host = if let Some(rest) = host_port.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    }
    .trim()
    .trim_end_matches('.');
    if host.is_empty() {
        return None;
    }

    Some(host.to_ascii_lowercase())
}

pub(super) fn is_region_like_label(label: &str) -> bool {
    let parts: Vec<&str> = label.split('-').collect();
    if parts.len() < 3 || parts.iter().any(|p| p.is_empty()) {
        return false;
    }
    if parts[0].len() != 2 || !parts[0].chars().all(|c| c.is_ascii_lowercase()) {
        return false;
    }
    if !parts
        .last()
        .map(|p| p.chars().all(|c| c.is_ascii_digit()))
        .unwrap_or(false)
    {
        return false;
    }
    parts[1..parts.len() - 1].iter().all(|segment| {
        segment
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
    })
}

pub(super) fn infer_region_from_host(host: &str) -> Option<String> {
    if host == "s3.amazonaws.com" || host.ends_with(".s3.amazonaws.com") {
        return Some("us-east-1".to_string());
    }

    let do_suffix = ".digitaloceanspaces.com";
    if let Some(prefix) = host.strip_suffix(do_suffix) {
        let prefix = prefix.trim_end_matches('.');
        if !prefix.is_empty() {
            return prefix.rsplit('.').next().map(|s| s.to_string());
        }
    }

    for label in host.split('.') {
        if is_region_like_label(label) {
            return Some(label.to_string());
        }
    }

    None
}

pub(super) fn resolve_region(endpoint: &str, region: &str) -> Result<String, String> {
    let provided = region.trim();
    if !provided.is_empty() {
        return Ok(provided.to_string());
    }

    let host = parse_endpoint_host(endpoint).ok_or_else(|| {
        "Region is required when endpoint host cannot be parsed. Enter region (for example: nyc3 or us-east-1)."
            .to_string()
    })?;

    infer_region_from_host(&host).ok_or_else(|| {
        "Region is required for this endpoint. Enter region manually (for example: nyc3 or us-east-1)."
            .to_string()
    })
}

/// Strip a virtual-hosted bucket label from a known AWS S3 host.
///
/// Accepts `<bucket>.s3.amazonaws.com`, `<bucket>.s3.<region>.amazonaws.com`,
/// `<bucket>.s3-<region>.amazonaws.com` and the dualstack forms, returning the
/// service endpoint and extracted bucket. Foreign hosts are left untouched:
/// stripping a label there would corrupt legitimate hostnames.
pub(super) fn strip_aws_virtual_host(host: &str) -> Option<(String, String)> {
    let suffix = [".amazonaws.com", ".amazonaws.com.cn"]
        .into_iter()
        .find(|suffix| host.ends_with(suffix))?;
    // Strip exactly one suffix. `trim_end_matches` removed repeated suffixes, so
    // `bucket.s3.amazonaws.com.amazonaws.com` became the real S3 endpoint.
    let rest = host.strip_suffix(suffix)?;
    let labels: Vec<&str> = rest.split('.').collect();
    // An `amazonaws` label left in front of the partition suffix means the name
    // is an AWS name nested inside another one, not a virtual-hosted bucket.
    if labels.contains(&"amazonaws") {
        return None;
    }
    let s3_index = labels.iter().position(|label| is_s3_service_label(label))?;
    // Only a single leading bucket label is a virtual-hosted address; an `s3`
    // label at position 0 means this is already the service endpoint.
    if s3_index != 1 {
        return None;
    }
    let bucket = labels[0].to_string();
    if bucket.is_empty() {
        return None;
    }
    Some((format!("{}{}", labels[1..].join("."), suffix), bucket))
}

/// The S3 service labels that may follow a virtual-hosted bucket: `s3`, its
/// dash-form regional name (`s3-us-west-2`), and the fixed variants `s3-fips`,
/// `s3-accelerate` and `s3-external-1`. Other `s3-` labels name other services
/// (`s3-control`, `s3-accesspoint`, `s3-website-<region>`), so a bucket label in
/// front of them is not a virtual-hosted S3 address.
fn is_s3_service_label(label: &str) -> bool {
    match label {
        "s3" | "s3-fips" | "s3-accelerate" | "s3-external-1" => true,
        _ => label.strip_prefix("s3-").is_some_and(is_region_like_label),
    }
}

/// Hostnames that resolve to a cloud instance metadata service. These are
/// never valid S3 endpoints, and following them would let a saved connection
/// reach credentials inside the user's cloud account.
const BLOCKED_METADATA_HOSTS: &[&str] = &[
    "metadata.google.internal",
    "metadata.goog",
    "instance-data",
    "instance-data.ec2.internal",
    "metadata.azure.com",
];

pub(crate) fn is_blocked_metadata_host(host: &str) -> bool {
    let host = host.trim_end_matches('.');
    BLOCKED_METADATA_HOSTS.iter().any(|blocked| {
        host == *blocked
            || host
                .strip_suffix(blocked)
                .is_some_and(|prefix| prefix.ends_with('.'))
    })
}

/// Describe why an IP literal is unsafe as an S3 endpoint host. Loopback and
/// private LAN ranges stay allowed because MinIO and local gateways use them.
pub(crate) fn blocked_ip_kind(ip: std::net::IpAddr) -> Option<&'static str> {
    match ip {
        std::net::IpAddr::V4(v4) => {
            let octets = v4.octets();
            if v4.is_link_local() {
                Some("IPv4 link-local")
            } else if octets[0] == 0 {
                // All of 0.0.0.0/8 ("this network"). Most of it reaches the local
                // host on common stacks, so `0.0.0.0` alone is not enough.
                Some("unspecified (0.0.0.0/8)")
            } else if v4.is_broadcast() {
                Some("broadcast")
            } else if v4.is_multicast() {
                Some("IPv4 multicast")
            } else if octets[0] == 100 && (64..=127).contains(&octets[1]) {
                // 100.64.0.0/10 is carrier-grade NAT, and several clouds host
                // instance metadata there (for example 100.100.100.200).
                Some("IPv4 carrier-grade NAT")
            } else if octets == [168, 63, 129, 16] {
                // Azure's wire-server / instance metadata address.
                Some("cloud instance metadata")
            } else if octets == [192, 0, 0, 192] {
                Some("cloud instance metadata")
            } else {
                None
            }
        }
        std::net::IpAddr::V6(v6) => {
            let segments = v6.segments();
            if v6.is_unspecified() {
                Some("unspecified")
            } else if v6.is_multicast() {
                Some("IPv6 multicast")
            } else if (segments[0] & 0xffc0) == 0xfe80 {
                Some("IPv6 link-local")
            } else if v6.is_loopback() {
                // `::1` would otherwise be read below as the IPv4-compatible
                // address 0.0.0.1, which now falls in 0.0.0.0/8. Loopback stays
                // allowed for local development endpoints.
                None
            } else if segments[0] == 0xfd00 && segments[1] == 0x0ec2 {
                // AWS IPv6 instance metadata lives in `fd00:ec2::/32`.
                Some("IPv6 instance metadata")
            } else if segments[0] == 0xfd20 && segments[1] == 0x00ce {
                // Google Cloud IPv6 metadata (`fd20:ce::254`).
                Some("IPv6 instance metadata")
            } else {
                // Also catch IPv4-mapped/compatible forms such as
                // `::ffff:169.254.169.254`, which embed a blocked v4 address.
                v6.to_ipv4()
                    .and_then(|v4| blocked_ip_kind(std::net::IpAddr::V4(v4)))
            }
        }
    }
}

/// Reject numeric hosts that only *look* like an IPv4 literal.
///
/// Some resolvers accept `127.1`, `0177.0.0.1`, or `2852039166` and map them to
/// an address. Parsing only the canonical dotted-quad form keeps the address
/// classification below authoritative for every numeric host, instead of letting
/// a non-canonical spelling reach the resolver unclassified.
pub(crate) fn is_non_canonical_ipv4(host: &str) -> bool {
    let host = host.trim_end_matches('.');
    if host.is_empty() {
        return false;
    }
    // Every label must be decimal or `0x` hexadecimal. A host with any other
    // label is a name, not a numeric literal. Hex labels are refused outright:
    // `0x7f000001` and `0x7f.0.0.1` name 127.0.0.1 to inet_aton-style resolvers.
    let mut has_hex_label = false;
    let numeric = host.split('.').all(|label| {
        match label
            .strip_prefix("0x")
            .or_else(|| label.strip_prefix("0X"))
        {
            Some(digits) => {
                has_hex_label = true;
                digits.bytes().all(|byte| byte.is_ascii_hexdigit())
            }
            None => !label.is_empty() && label.bytes().all(|byte| byte.is_ascii_digit()),
        }
    });
    if !numeric {
        return false;
    }
    if has_hex_label {
        return true;
    }
    if host.parse::<std::net::Ipv4Addr>().is_err() {
        return true;
    }
    host.split('.')
        .any(|segment| segment.len() > 1 && segment.starts_with('0'))
}

/// True for addresses that are plausibly a local development endpoint.
/// Plaintext HTTP is still refused for every public address.
fn is_private_or_loopback_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => v4.is_loopback() || v4.is_private() || v4.is_link_local(),
        std::net::IpAddr::V6(v6) => {
            v6.is_loopback() || v6.is_unique_local() || v6.is_unicast_link_local()
        }
    }
}

fn host_is_private_or_loopback(host: &str) -> bool {
    let unbracketed = host
        .strip_prefix('[')
        .and_then(|rest| rest.strip_suffix(']'))
        .unwrap_or(host)
        .trim_end_matches('.');
    let literal = unbracketed.split('%').next().unwrap_or(unbracketed);
    if let Ok(ip) = literal.parse::<std::net::IpAddr>() {
        return is_private_or_loopback_ip(ip);
    }
    unbracketed.eq_ignore_ascii_case("localhost") || unbracketed.ends_with(".localhost")
}

fn validate_endpoint_host(host: &str, endpoint: &str) -> Result<(), String> {
    let unbracketed = host
        .strip_prefix('[')
        .and_then(|rest| rest.strip_suffix(']'))
        .unwrap_or(host)
        .trim_end_matches('.');
    if is_blocked_metadata_host(unbracketed) {
        return Err(format!(
            "Endpoint '{endpoint}' uses a cloud metadata host, which is not allowed."
        ));
    }
    // A scoped IPv6 literal carries a zone identifier (`fe80::1%25eth0` in a
    // URL); drop it so the address is still classified as link-local.
    let ip_literal = unbracketed.split('%').next().unwrap_or(unbracketed);
    if let Ok(ip) = ip_literal.parse::<std::net::IpAddr>() {
        if let Some(kind) = blocked_ip_kind(ip) {
            return Err(format!(
                "Endpoint '{endpoint}' uses an unsafe {kind} address, which is not allowed."
            ));
        }
    } else if is_non_canonical_ipv4(ip_literal) {
        return Err(format!(
            "Endpoint '{endpoint}' uses a non-canonical IPv4 literal, which is not allowed; use the dotted-quad form."
        ));
    }
    Ok(())
}

/// True when the endpoint's scheme is plaintext `http`, in any letter case.
pub(super) fn endpoint_is_plaintext_http(endpoint: &str) -> bool {
    endpoint
        .trim_start()
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("http://"))
}

/// Decide whether one resolved address may serve this endpoint. The connect
/// check and the per-lookup resolver both call this, so they apply one policy.
fn check_resolved_address(
    endpoint: &str,
    plaintext_http: bool,
    address: std::net::IpAddr,
) -> Result<(), String> {
    if let Some(kind) = blocked_ip_kind(address) {
        return Err(format!(
            "Endpoint '{endpoint}' resolves to an unsafe {kind} address ({address}), which is not allowed."
        ));
    }
    if plaintext_http && !is_private_or_loopback_ip(address) {
        return Err(format!(
            "Endpoint '{endpoint}' resolves to public address {address} over plaintext HTTP. Use \
             https:// so credentials and object data are not sent in the clear."
        ));
    }
    Ok(())
}

/// Operating-system lookup of a hostname, with no port.
async fn system_lookup(host: &str) -> Result<Vec<std::net::IpAddr>, String> {
    tokio::net::lookup_host((host, 0))
        .await
        .map(|addresses| addresses.map(|address| address.ip()).collect())
        .map_err(|err| err.to_string())
}

/// Resolve a hostname and reject every address that names a metadata service.
///
/// This is the early, connect-time check, so a bad endpoint fails with a clear
/// message. It does not stop DNS rebinding: the SDK resolves the host again for
/// each request, and the S3 client checks every one of those lookups through
/// `ValidatingResolver`. All returned addresses are classified, not just the
/// first, so a mixed answer cannot hide one unsafe target behind a safe one.
pub(super) async fn validate_endpoint_resolution(endpoint: &str) -> Result<(), String> {
    let host = parse_endpoint_host(endpoint).ok_or_else(|| {
        "Endpoint URL has no host; enter a full endpoint such as https://s3.amazonaws.com."
            .to_string()
    })?;
    if host.parse::<std::net::IpAddr>().is_ok() {
        return Ok(());
    }
    if is_non_canonical_ipv4(&host) {
        return Err(format!(
            "Endpoint '{endpoint}' uses a non-canonical IPv4 literal, which is not allowed; use the dotted-quad form."
        ));
    }

    let resolved = system_lookup(&host)
        .await
        .map_err(|err| format!("Endpoint '{endpoint}' could not be resolved: {err}"))?;
    if resolved.is_empty() {
        return Err(format!(
            "Endpoint '{endpoint}' did not resolve to any address."
        ));
    }
    let plaintext_http = endpoint_is_plaintext_http(endpoint);
    for address in resolved {
        check_resolved_address(endpoint, plaintext_http, address)?;
    }
    Ok(())
}

/// The addresses of one lookup that pass the endpoint policy, in answer order.
/// Refused addresses are dropped. When none pass, the error is the first
/// refusal, or that nothing resolved.
pub(crate) fn filter_resolved_addresses(
    endpoint: &str,
    plaintext_http: bool,
    addresses: Vec<std::net::IpAddr>,
) -> Result<Vec<std::net::IpAddr>, String> {
    let mut allowed = Vec::with_capacity(addresses.len());
    let mut first_refusal: Option<String> = None;
    for address in addresses {
        match check_resolved_address(endpoint, plaintext_http, address) {
            Ok(()) => allowed.push(address),
            Err(reason) => {
                if first_refusal.is_none() {
                    first_refusal = Some(reason);
                }
            }
        }
    }
    if allowed.is_empty() {
        return Err(first_refusal
            .unwrap_or_else(|| format!("Endpoint '{endpoint}' did not resolve to any address.")));
    }
    Ok(allowed)
}

/// Future returned by a host lookup: the addresses a hostname resolves to.
pub(crate) type HostLookupFuture =
    Pin<Box<dyn Future<Output = Result<Vec<std::net::IpAddr>, String>> + Send>>;

/// A hostname lookup. Production uses the operating-system resolver; tests
/// inject a fixed or changing answer to exercise DNS rebinding.
pub(crate) type HostLookup = Arc<dyn Fn(String) -> HostLookupFuture + Send + Sync>;

pub(crate) fn system_host_lookup() -> HostLookup {
    Arc::new(|host: String| -> HostLookupFuture {
        Box::pin(async move { system_lookup(&host).await })
    })
}

/// The DNS resolver the S3 HTTP client installs (H-07).
///
/// The SDK's connector asks this resolver for the endpoint host on every lookup
/// and dials only the addresses it returns. Each answer is checked with the same
/// policy as the connect check, so a lookup that rebinds to a metadata address
/// is refused even after an earlier lookup passed. An answer where no address
/// passes is an error.
#[derive(Clone)]
pub(crate) struct ValidatingResolver {
    endpoint: String,
    plaintext_http: bool,
    lookup: HostLookup,
}

impl ValidatingResolver {
    pub(crate) fn new(endpoint: &str, lookup: HostLookup) -> Self {
        Self {
            endpoint: endpoint.to_string(),
            plaintext_http: endpoint_is_plaintext_http(endpoint),
            lookup,
        }
    }

    /// A resolver that uses the operating-system lookup.
    pub(crate) fn system(endpoint: &str) -> Self {
        Self::new(endpoint, system_host_lookup())
    }

    async fn resolve_checked(&self, host: &str) -> Result<Vec<std::net::IpAddr>, String> {
        let addresses = (self.lookup)(host.to_string()).await?;
        filter_resolved_addresses(&self.endpoint, self.plaintext_http, addresses)
    }
}

impl fmt::Debug for ValidatingResolver {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ValidatingResolver")
            .field("endpoint", &self.endpoint)
            .field("plaintext_http", &self.plaintext_http)
            .finish_non_exhaustive()
    }
}

impl ResolveDns for ValidatingResolver {
    fn resolve_dns<'a>(&'a self, name: &'a str) -> DnsFuture<'a> {
        DnsFuture::new(async move {
            self.resolve_checked(name)
                .await
                .map_err(ResolveDnsError::new)
        })
    }
}

/// The one port parser for endpoints. Provider detection and the address
/// check must agree on the port, so there is no second copy.
pub(super) fn parse_endpoint_port(endpoint: &str) -> Option<u16> {
    let trimmed = endpoint.trim();
    let after_scheme = trimmed.split_once("://").map_or(trimmed, |(_, rest)| rest);
    let authority_end = after_scheme
        .find(['/', '?', '#'])
        .unwrap_or(after_scheme.len());
    let authority = after_scheme[..authority_end].trim();
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let port = if host_port.starts_with('[') {
        host_port.split_once("]:")?.1
    } else {
        host_port.rsplit_once(':')?.1
    };
    port.parse().ok()
}

/// Split an endpoint authority (without userinfo) into host and optional port.
///
/// A bracketed IPv6 literal keeps its brackets in the host, and any text after
/// the closing bracket must be `:port`. An unbracketed authority with several
/// colons is an IPv6 address with no port. Otherwise the text after the last
/// colon is the port, and it must parse as one (see `parse_strict_port`).
fn split_host_and_port(host_port: &str) -> Result<(&str, Option<u16>), String> {
    if let Some(rest) = host_port.strip_prefix('[') {
        let close = rest
            .find(']')
            .ok_or_else(|| "has an unterminated IPv6 literal.".to_string())?;
        let host = &host_port[..close + 2];
        return match &rest[close + 1..] {
            "" => Ok((host, None)),
            after => match after.strip_prefix(':') {
                Some(port) => Ok((host, Some(parse_strict_port(port)?))),
                None => Err("has text after its IPv6 literal that is not a port.".to_string()),
            },
        };
    }
    if host_port.matches(':').count() > 1 {
        return Ok((host_port, None));
    }
    match host_port.rsplit_once(':') {
        Some((host, port)) => Ok((host, Some(parse_strict_port(port)?))),
        None => Ok((host_port, None)),
    }
}

/// A port is one to five ASCII digits whose value is 1 to 65535. An empty
/// port, a zero port and a signed or non-numeric port are all refused.
fn parse_strict_port(port: &str) -> Result<u16, String> {
    let digits_only = !port.is_empty() && port.bytes().all(|byte| byte.is_ascii_digit());
    port.parse::<u16>()
        .ok()
        .filter(|value| digits_only && *value > 0)
        .ok_or_else(|| "has an invalid port; use a number from 1 to 65535.".to_string())
}

/// Normalize an endpoint string into a full URL suitable for the AWS SDK.
pub(super) fn normalize_endpoint(raw: &str) -> Result<(String, Option<String>), String> {
    let trimmed = raw.trim().trim_end_matches('/');

    // Ensure scheme is present.
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else {
        format!("https://{}", trimmed)
    };

    // Infallible by construction above, but a panic here would abort the whole
    // app (panic = "abort"), so fail with a graceful error instead.
    let (scheme_as_written, after_scheme) = with_scheme.split_once("://").ok_or_else(|| {
        "Endpoint URL is malformed; include a scheme such as https://.".to_string()
    })?;
    // Scheme names are case-insensitive. Only HTTP(S) is an endpoint, and the
    // URL built below carries the lowercase form, so the port default and the
    // plaintext check see the same scheme the SDK connects with.
    let scheme = scheme_as_written.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err(format!(
            "Endpoint '{trimmed}' uses an unsupported scheme; use https:// (or http:// for a local endpoint)."
        ));
    }
    // Split authority, path, query, and fragment explicitly. Treating a query
    // or fragment as part of the host produced endpoints such as
    // `https://host?x=1`, which the SDK then failed to resolve.
    let authority_end = after_scheme
        .find(['/', '?', '#'])
        .unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    let remainder = after_scheme[authority_end..].trim_start_matches('/');
    let path_end = remainder.find(['?', '#']).unwrap_or(remainder.len());
    let path = remainder[..path_end].trim_matches('/');

    // Userinfo is not part of a host. Drop it before parsing so a value like
    // `user@169.254.169.254` cannot smuggle a blocked address past validation.
    let host_port = authority.rsplit('@').next().unwrap_or(authority);

    // Separate host from optional port. A malformed port is refused rather than
    // folded into the host.
    let (host, port) = split_host_and_port(host_port)
        .map_err(|reason| format!("Endpoint '{trimmed}' {reason}"))?;

    let host_lower = host.to_ascii_lowercase();
    // SigV4 credentials, presigned URLs, and object bodies are all readable on
    // the wire. HTTPS is required for every public host; plaintext HTTP is kept
    // only for loopback/private development endpoints (MinIO on a LAN, etc.).
    if scheme == "http" && !host_is_private_or_loopback(&host_lower) {
        return Err(format!(
            "Endpoint '{trimmed}' uses plaintext HTTP to a non-local host. Use https:// so \
             credentials and object data are not sent in the clear."
        ));
    }
    validate_endpoint_host(&host_lower, trimmed)?;

    // A single trailing path segment is accepted as a bucket hint (pasting a
    // bucket URL). Anything deeper is a reverse-proxy base path that
    // path-style request building cannot preserve, so reject it rather than
    // silently dropping segments.
    if path.contains('/') {
        return Err(
            "Endpoint URLs with a base path are not supported; use the service endpoint."
                .to_string(),
        );
    }

    let mut bucket_hint: Option<String> = if path.is_empty() {
        None
    } else {
        Some(path.to_string())
    };

    let do_suffix = ".digitaloceanspaces.com";
    let normalized_host = if let Some((endpoint, bucket)) = strip_aws_virtual_host(&host_lower) {
        if let Some(path_bucket) = bucket_hint.as_ref() {
            if path_bucket != &bucket {
                return Err(format!(
                    "Endpoint names bucket '{}' in its host and '{}' in its path; remove one of them.",
                    bucket, path_bucket
                ));
            }
        }
        bucket_hint = Some(bucket);
        endpoint
    } else if let Some(prefix) = host_lower.strip_suffix(do_suffix) {
        let parts: Vec<&str> = prefix.split('.').collect();
        if parts.len() >= 2 {
            let host_bucket = parts[..parts.len() - 1].join(".");
            if let Some(path_bucket) = bucket_hint.as_ref() {
                if path_bucket != &host_bucket {
                    return Err(format!(
                        "Endpoint names bucket '{}' in its host and '{}' in its path; remove one of them.",
                        host_bucket, path_bucket
                    ));
                }
            }
            bucket_hint = Some(host_bucket);
            format!("{}{}", parts[parts.len() - 1], do_suffix)
        } else {
            host_lower
        }
    } else {
        host_lower
    };

    let url = match port {
        Some(p) => format!("{}://{}:{}", scheme, normalized_host, p),
        None => format!("{}://{}", scheme, normalized_host),
    };

    if normalized_host.is_empty() {
        return Err(
            "Endpoint URL has no host; enter a full endpoint such as https://s3.amazonaws.com."
                .to_string(),
        );
    }

    Ok((url, bucket_hint))
}

/// Decode a key or prefix returned by a listing requested with
/// `encoding-type=url`.
///
/// Without it S3 emits keys raw inside XML, and a key containing a character
/// XML 1.0 forbids (for example a control byte) makes the whole page
/// unparseable. Continuation tokens are opaque and must never be decoded.
///
/// S3 form-encodes these values: a space arrives as `+` and a literal plus as
/// `%2B`. Percent-decoding alone would turn the key `a b` into `a+b`, which
/// then addresses a different (or missing) object. Some S3-compatible servers
/// percent-encode instead (space as `%20`) and leave `+` raw, so the encoding
/// is judged per response: a `%20` anywhere proves a percent encoder, since a
/// form encoder never emits it and a literal `%` is always sent as `%25`.
#[derive(Clone, Copy, Debug)]
pub(super) struct ListedEncoding {
    pub(super) plus_is_space: bool,
    decode_percent: bool,
}

impl ListedEncoding {
    /// A response that did not echo `encoding-type=url` carries raw keys.
    /// Decoding those would corrupt every key containing `%` or `+`.
    pub(super) fn raw() -> Self {
        Self {
            plus_is_space: false,
            decode_percent: false,
        }
    }

    pub(super) fn detect<'a>(values: impl IntoIterator<Item = &'a str>) -> Self {
        let percent_encoder = values.into_iter().any(|value| value.contains("%20"));
        Self {
            plus_is_space: !percent_encoder,
            decode_percent: true,
        }
    }

    pub(super) fn decode(self, value: &str) -> String {
        if !self.decode_percent {
            return value.to_string();
        }
        let value = if self.plus_is_space {
            value.replace('+', " ")
        } else {
            value.to_string()
        };
        match urlencoding::decode(&value) {
            Ok(decoded) => decoded.into_owned(),
            Err(_) => value,
        }
    }
}

/// Encoding style is a property of the server, learned from every listed value
/// the connection has returned. Judging each page independently made a page
/// without a `%20` fall back to form decoding, turning `a+b` into `a b` on the
/// next request even though the server had already shown itself to be a
/// percent encoder. The cache is keyed by endpoint URL so one connection's
/// behaviour cannot leak into another.
fn listed_encoding_cache() -> &'static Mutex<HashMap<String, bool>> {
    static CACHE: OnceLock<Mutex<HashMap<String, bool>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Drop every learned encoding style. Called when the live S3 session changes
/// so two endpoints that both use a bucket name such as `media` cannot poison
/// each other's `+`/`%20` interpretation.
pub(super) fn clear_listed_encoding_cache() {
    if let Ok(mut cache) = listed_encoding_cache().lock() {
        cache.clear();
    }
}

fn listed_values(
    output: &aws_sdk_s3::operation::list_objects_v2::ListObjectsV2Output,
) -> impl Iterator<Item = &str> {
    output
        .contents()
        .iter()
        .filter_map(|object| object.key())
        .chain(output.common_prefixes().iter().filter_map(|p| p.prefix()))
        .chain(output.prefix())
        .chain(output.start_after())
}

/// Judge one listing response by every encoded value it carries: keys,
/// common prefixes, and the echoed request prefix and start-after.
pub(super) fn listed_encoding(
    output: &aws_sdk_s3::operation::list_objects_v2::ListObjectsV2Output,
) -> ListedEncoding {
    if output.encoding_type() != Some(&EncodingType::Url) {
        return ListedEncoding::raw();
    }
    ListedEncoding::detect(listed_values(output))
}

/// Same decision, but remembers the encoding style observed for this bucket
/// across pages. The server's encoding behaviour does not change page to page,
/// so a page without `%20` must not flip the `+` interpretation established by
/// an earlier page.
///
/// The process holds at most one live S3 session, and the cache is cleared
/// whenever that session is installed or invalidated. Bucket-only keys are
/// therefore safe: a new endpoint with the same bucket name cannot inherit the
/// previous endpoint's decoding style. (`clear_listed_encoding_cache` is called
/// from both paths; do not remove those calls without adding the endpoint to
/// this key.)
pub(super) fn listed_encoding_for(
    bucket: &str,
    output: &aws_sdk_s3::operation::list_objects_v2::ListObjectsV2Output,
) -> ListedEncoding {
    if output.encoding_type() != Some(&EncodingType::Url) {
        return ListedEncoding::raw();
    }
    let mut page = listed_encoding(output);
    let key = bucket.to_string();
    if let Ok(mut cache) = listed_encoding_cache().lock() {
        match cache.get(&key) {
            Some(true) => page.plus_is_space = false,
            Some(false) => {}
            None => {
                cache.insert(key.clone(), !page.plus_is_space);
            }
        }
        if !page.plus_is_space {
            cache.insert(key, true);
        }
    }
    page
}

#[cfg(test)]
mod tests {
    use super::*;

    // Failure-mode inventory for endpoint parsing (M-07):
    // - scheme case and allowlist: `HTTP://` kept uppercase, `ftp://` accepted
    // - port: empty, zero, >65535 and non-numeric ports accepted
    // - IPv4 spellings: hex `0x` labels read by the resolver, not refused
    // - this-network block: only 0.0.0.0 blocked, not 0.0.0.0/8
    // - virtual-host rewrite: trim_end_matches strips repeated suffixes, and
    //   broad `s3-` prefix rewrites s3-control / s3-accesspoint hosts

    #[test]
    fn normalize_endpoint_accepts_only_http_and_https_schemes() {
        assert_eq!(
            normalize_endpoint("HTTPS://s3.example.com")
                .expect("uppercase HTTPS is valid")
                .0,
            "https://s3.example.com"
        );
        assert_eq!(
            normalize_endpoint("HTTP://localhost:9000")
                .expect("uppercase HTTP is valid for a local host")
                .0,
            "http://localhost:9000"
        );
        for endpoint in [
            "ftp://s3.example.com",
            "s3://mybucket",
            "gopher://localhost:9000",
        ] {
            assert!(
                normalize_endpoint(endpoint).is_err(),
                "{endpoint} must be refused by the scheme allowlist"
            );
        }
    }

    #[test]
    fn normalize_endpoint_rejects_malformed_and_out_of_range_ports() {
        for endpoint in [
            "https://s3.example.com:",
            "https://s3.example.com:0",
            "https://s3.example.com:65536",
            "https://s3.example.com:99999",
            "https://s3.example.com:abc",
            "https://[2001:db8::1]:",
        ] {
            assert!(
                normalize_endpoint(endpoint).is_err(),
                "{endpoint} must be refused as a bad port"
            );
        }
        assert_eq!(
            normalize_endpoint("https://s3.example.com:65535")
                .expect("65535 is the highest port")
                .0,
            "https://s3.example.com:65535"
        );
        assert_eq!(
            normalize_endpoint("http://[::1]:9000")
                .expect("bracketed IPv6 with a port")
                .0,
            "http://[::1]:9000"
        );
    }

    #[test]
    fn hex_ipv4_spellings_are_non_canonical() {
        for host in ["0x7f.0.0.1", "0X7F.0.0.1", "0x7f000001", "10.0x0.0.1"] {
            assert!(is_non_canonical_ipv4(host), "{host} must be non-canonical");
        }
        for host in ["s3.example.com", "0xdeadbeef.example.com", "93.184.216.34"] {
            assert!(!is_non_canonical_ipv4(host), "{host} must not be flagged");
        }
    }

    #[test]
    fn normalize_endpoint_refuses_hex_ipv4_spellings() {
        for endpoint in [
            "https://0x7f.0.0.1",
            "https://0x7f000001:443",
            "https://0xa9fea9fe",
        ] {
            assert!(
                normalize_endpoint(endpoint).is_err(),
                "{endpoint} must be refused as a non-canonical IPv4 literal"
            );
        }
    }

    #[test]
    fn blocked_ip_kind_covers_the_whole_this_network_block() {
        for ip in ["0.0.0.0", "0.1.2.3", "0.255.255.255"] {
            let address: std::net::IpAddr = ip.parse().expect("literal IPv4");
            assert!(
                blocked_ip_kind(address).is_some(),
                "{ip} is in 0.0.0.0/8 and must be blocked"
            );
        }
        for ip in ["1.0.0.0", "10.0.0.1", "127.0.0.1", "93.184.216.34"] {
            let address: std::net::IpAddr = ip.parse().expect("literal IPv4");
            assert!(blocked_ip_kind(address).is_none(), "{ip} must stay allowed");
        }
    }

    #[test]
    fn normalize_endpoint_refuses_the_this_network_block_and_its_v6_mapping() {
        for endpoint in [
            "https://0.1.2.3",
            "https://0.255.0.1:9000",
            "https://[::ffff:0.1.2.3]",
        ] {
            assert!(
                normalize_endpoint(endpoint).is_err(),
                "{endpoint} must be refused"
            );
        }
    }

    #[test]
    fn strip_aws_virtual_host_only_rewrites_s3_service_labels() {
        let stripped = |host: &str| strip_aws_virtual_host(host);
        assert_eq!(
            stripped("mybucket.s3.us-east-1.amazonaws.com"),
            Some((
                "s3.us-east-1.amazonaws.com".to_string(),
                "mybucket".to_string()
            ))
        );
        assert_eq!(
            stripped("mybucket.s3-us-west-2.amazonaws.com"),
            Some((
                "s3-us-west-2.amazonaws.com".to_string(),
                "mybucket".to_string()
            ))
        );
        assert_eq!(
            stripped("mybucket.s3-fips.us-east-2.amazonaws.com"),
            Some((
                "s3-fips.us-east-2.amazonaws.com".to_string(),
                "mybucket".to_string()
            ))
        );
        assert_eq!(
            stripped("mybucket.s3-accelerate.amazonaws.com"),
            Some((
                "s3-accelerate.amazonaws.com".to_string(),
                "mybucket".to_string()
            ))
        );
        for host in [
            "mybucket.s3-control.us-east-1.amazonaws.com",
            "mybucket.s3-accesspoint.us-east-1.amazonaws.com",
            "mybucket.s3-website-us-east-1.amazonaws.com",
            "mybucket.s3-control.amazonaws.com",
            "bucket.s3.amazonaws.com.amazonaws.com",
            "s3.us-east-1.amazonaws.com",
        ] {
            assert_eq!(stripped(host), None, "{host} is not an S3 virtual host");
        }
    }

    #[test]
    fn normalize_endpoint_does_not_rewrite_control_or_access_point_hosts() {
        for (endpoint, expected) in [
            (
                "https://mybucket.s3-control.us-east-1.amazonaws.com",
                "https://mybucket.s3-control.us-east-1.amazonaws.com",
            ),
            (
                "https://mybucket.s3-accesspoint.us-east-1.amazonaws.com",
                "https://mybucket.s3-accesspoint.us-east-1.amazonaws.com",
            ),
        ] {
            let (url, bucket) = normalize_endpoint(endpoint).expect("valid host");
            assert_eq!(url, expected);
            assert_eq!(bucket, None);
        }
    }

    // H-07: the SDK resolves the host again for every request. These tests pin
    // the resolver the S3 client installs: each lookup is checked, refused
    // addresses never reach the connector, and an all-refused answer errors.

    fn ip(literal: &str) -> std::net::IpAddr {
        literal.parse().expect("literal IP address")
    }

    fn fixed_lookup(answer: Vec<std::net::IpAddr>) -> HostLookup {
        std::sync::Arc::new(move |_host: String| -> HostLookupFuture {
            let answer = answer.clone();
            Box::pin(async move { Ok(answer) })
        })
    }

    #[test]
    fn endpoint_plaintext_check_ignores_scheme_case() {
        assert!(endpoint_is_plaintext_http("HTTP://minio.local:9000"));
        assert!(endpoint_is_plaintext_http("  http://localhost:9000"));
        assert!(!endpoint_is_plaintext_http("HTTPS://s3.example.com"));
    }

    #[tokio::test]
    async fn resolver_keeps_a_public_address() {
        let resolver = ValidatingResolver::new(
            "https://s3.example.com",
            fixed_lookup(vec![ip("93.184.216.34")]),
        );
        let addresses = resolver
            .resolve_dns("s3.example.com")
            .await
            .expect("a public address passes");
        assert_eq!(addresses, vec![ip("93.184.216.34")]);
    }

    #[tokio::test]
    async fn resolver_refuses_a_blocked_address() {
        let resolver = ValidatingResolver::new(
            "https://rebind.example.com",
            fixed_lookup(vec![ip("169.254.169.254")]),
        );
        assert!(
            resolver.resolve_dns("rebind.example.com").await.is_err(),
            "a metadata address must never reach the connector"
        );
    }

    #[tokio::test]
    async fn resolver_returns_only_the_allowed_addresses_of_a_mixed_answer() {
        let resolver = ValidatingResolver::new(
            "https://s3.example.com",
            fixed_lookup(vec![
                ip("169.254.169.254"),
                ip("93.184.216.34"),
                ip("fd00:ec2::254"),
                ip("10.0.0.5"),
            ]),
        );
        let addresses = resolver
            .resolve_dns("s3.example.com")
            .await
            .expect("a mixed answer keeps its allowed addresses");
        assert_eq!(addresses, vec![ip("93.184.216.34"), ip("10.0.0.5")]);
    }

    #[tokio::test]
    async fn resolver_errors_when_every_address_is_blocked() {
        let resolver = ValidatingResolver::new(
            "https://s3.example.com",
            fixed_lookup(vec![
                ip("169.254.169.254"),
                ip("0.1.2.3"),
                ip("fd00:ec2::254"),
            ]),
        );
        assert!(resolver.resolve_dns("s3.example.com").await.is_err());
    }

    #[tokio::test]
    async fn resolver_errors_on_an_empty_answer() {
        let resolver = ValidatingResolver::new("https://s3.example.com", fixed_lookup(Vec::new()));
        assert!(resolver.resolve_dns("s3.example.com").await.is_err());
    }

    #[tokio::test]
    async fn plaintext_resolver_refuses_public_addresses_and_keeps_private_ones() {
        let public = ValidatingResolver::new(
            "http://minio.example.com:9000",
            fixed_lookup(vec![ip("93.184.216.34")]),
        );
        assert!(
            public.resolve_dns("minio.example.com").await.is_err(),
            "public address over plaintext HTTP must be refused"
        );
        let private = ValidatingResolver::new(
            "http://minio.example.com:9000",
            fixed_lookup(vec![ip("10.0.0.5"), ip("127.0.0.1")]),
        );
        let addresses = private
            .resolve_dns("minio.example.com")
            .await
            .expect("private and loopback addresses stay allowed over HTTP");
        assert_eq!(addresses, vec![ip("10.0.0.5"), ip("127.0.0.1")]);
    }

    #[tokio::test]
    async fn resolver_rechecks_every_lookup_so_a_rebinding_answer_is_refused() {
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = calls.clone();
        let lookup: HostLookup = std::sync::Arc::new(move |_host: String| -> HostLookupFuture {
            let call = counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let answer = if call == 0 {
                ip("93.184.216.34")
            } else {
                ip("169.254.169.254")
            };
            Box::pin(async move { Ok(vec![answer]) })
        });
        let resolver = ValidatingResolver::new("https://rebind.example.com", lookup);
        assert!(resolver.resolve_dns("rebind.example.com").await.is_ok());
        assert!(
            resolver.resolve_dns("rebind.example.com").await.is_err(),
            "a later lookup that rebinds to metadata must be checked again"
        );
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[test]
    fn digitalocean_spaces_normalization_preserves_dotted_buckets_and_region_suffix() {
        let (endpoint, bucket) =
            normalize_endpoint("https://my.dotted.space.nyc3.digitaloceanspaces.com")
                .expect("valid DO Spaces virtual host");
        assert_eq!(endpoint, "https://nyc3.digitaloceanspaces.com");
        assert_eq!(bucket.as_deref(), Some("my.dotted.space"));
        assert_eq!(
            infer_region_from_host("my.dotted.space.sfo3.digitaloceanspaces.com"),
            Some("sfo3".to_string())
        );
    }
}
