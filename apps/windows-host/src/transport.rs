//! Read-only, fixed-loopback Live Client transport. Errors deliberately omit response data.

use std::io::Read;
use std::sync::Mutex;
use std::time::Duration;

use reqwest::blocking::Client;
use reqwest::header::{ACCEPT, ACCEPT_ENCODING, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_TYPE};
use serde_json::Value;

pub const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const ENDPOINT: &str = "https://127.0.0.1:2999/liveclientdata/allgamedata";
const DEADLINE: Duration = Duration::from_secs(1);

pub struct LiveClientTransport {
    // A single idle connection is insufficient to limit simultaneous requests by itself.
    // Reject concurrent reads instead of letting callers queue or open extra sockets.
    client: Mutex<Client>,
}

impl LiveClientTransport {
    pub fn new(ca_pem: &[u8]) -> Result<Self, String> {
        if ca_pem.is_empty() || ca_pem.len() > 64 * 1024 {
            return Err("INVALID_TRUST_CERTIFICATE".into());
        }
        let certificates = reqwest::Certificate::from_pem_bundle(ca_pem)
            .map_err(|_| "INVALID_TRUST_CERTIFICATE".to_owned())?;
        if certificates.len() != 1 {
            return Err("INVALID_TRUST_CERTIFICATE".into());
        }
        let client = Client::builder()
            .tls_backend_rustls()
            .tls_certs_only(certificates)
            .tls_danger_accept_invalid_certs(false)
            .tls_danger_accept_invalid_hostnames(false)
            .https_only(true)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .referer(false)
            .no_gzip()
            .no_brotli()
            .no_deflate()
            .no_zstd()
            .http1_only()
            .pool_max_idle_per_host(1)
            .pool_idle_timeout(Duration::from_secs(10))
            .connect_timeout(DEADLINE)
            .timeout(DEADLINE)
            .build()
            .map_err(|_| "TRANSPORT_CONFIGURATION_FAILED".to_owned())?;
        Ok(Self {
            client: Mutex::new(client),
        })
    }

    pub fn read(&self) -> Result<Value, String> {
        let client = self
            .client
            .try_lock()
            .map_err(|_| "TRANSPORT_BUSY".to_owned())?;
        let response = client
            .get(ENDPOINT)
            .header(ACCEPT, "application/json")
            .header(ACCEPT_ENCODING, "identity")
            // This sets the inner async request's whole-body deadline. The blocking
            // client's timeout alone would restart its wait on each Read call.
            .timeout(DEADLINE)
            .send()
            .map_err(|_| "LIVE_CLIENT_UNAVAILABLE".to_owned())?;
        let status = response.status().as_u16();
        let headers = response.headers();
        let content_type = single_header(headers, CONTENT_TYPE)?.map(str::to_owned);
        let content_encoding = single_header(headers, CONTENT_ENCODING)?.map(str::to_owned);
        let content_length = single_header(headers, CONTENT_LENGTH)?
            .map(|value| {
                if value.is_empty() || !value.bytes().all(|c| c.is_ascii_digit()) {
                    return Err("INVALID_RESPONSE_HEADERS".to_owned());
                }
                value
                    .parse::<u64>()
                    .map_err(|_| "INVALID_RESPONSE_HEADERS".to_owned())
            })
            .transpose()?;
        decode_bounded(
            status,
            content_type.as_deref(),
            content_encoding.as_deref(),
            content_length,
            response,
        )
    }
}

fn single_header(
    headers: &reqwest::header::HeaderMap,
    name: reqwest::header::HeaderName,
) -> Result<Option<&str>, String> {
    let mut values = headers.get_all(name).iter();
    let value = values
        .next()
        .map(|value| {
            value
                .to_str()
                .map_err(|_| "INVALID_RESPONSE_HEADERS".to_owned())
        })
        .transpose()?;
    if values.next().is_some() {
        return Err("INVALID_RESPONSE_HEADERS".into());
    }
    Ok(value)
}

fn is_json_media_type(value: &str) -> bool {
    let mut parts = value.split(';');
    if !parts
        .next()
        .is_some_and(|part| part.trim().eq_ignore_ascii_case("application/json"))
    {
        return false;
    }
    // The endpoint has no supported content negotiation beyond UTF-8 JSON.
    match (parts.next(), parts.next()) {
        (None, None) => true,
        (Some(parameter), None) => parameter.split_once('=').is_some_and(|(key, value)| {
            key.trim().eq_ignore_ascii_case("charset")
                && (value.trim().eq_ignore_ascii_case("utf-8")
                    || value.trim().eq_ignore_ascii_case("\"utf-8\""))
        }),
        _ => false,
    }
}

fn decode_bounded(
    status: u16,
    content_type: Option<&str>,
    content_encoding: Option<&str>,
    content_length: Option<u64>,
    mut body: impl Read,
) -> Result<Value, String> {
    if status != 200 {
        return Err("UNEXPECTED_RESPONSE_STATUS".into());
    }
    if !content_type.is_some_and(is_json_media_type)
        || content_encoding.is_some_and(|encoding| !encoding.eq_ignore_ascii_case("identity"))
    {
        return Err("UNSUPPORTED_RESPONSE_FORMAT".into());
    }
    if content_length.is_some_and(|length| length > MAX_RESPONSE_BYTES as u64) {
        return Err("RESPONSE_TOO_LARGE".into());
    }
    let mut bytes = Vec::with_capacity(content_length.unwrap_or(8192).min(8192) as usize);
    let mut buffer = [0_u8; 8192];
    loop {
        // Probe one byte past the limit: exact-limit bodies still need EOF validation.
        let read_limit = buffer.len().min(MAX_RESPONSE_BYTES + 1 - bytes.len());
        let count = body
            .read(&mut buffer[..read_limit])
            .map_err(|_| "RESPONSE_READ_FAILED".to_owned())?;
        if count == 0 {
            break;
        }
        if bytes.len() + count > MAX_RESPONSE_BYTES {
            return Err("RESPONSE_TOO_LARGE".into());
        }
        bytes.extend_from_slice(&buffer[..count]);
    }
    if content_length.is_some_and(|length| length != bytes.len() as u64) {
        return Err("RESPONSE_LENGTH_MISMATCH".into());
    }
    serde_json::from_slice(&bytes).map_err(|_| "INVALID_RESPONSE_JSON".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{self, Cursor};

    struct MustNotRead;
    impl Read for MustNotRead {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            panic!("invalid response metadata must fail before reading its body");
        }
    }

    #[test]
    fn decodes_json_with_known_and_unknown_lengths() {
        for length in [None, Some(11)] {
            assert_eq!(
                decode_bounded(
                    200,
                    Some("application/json"),
                    None,
                    length,
                    Cursor::new(b"{\"ok\":true}")
                )
                .unwrap(),
                serde_json::json!({"ok": true})
            );
        }
        assert!(
            decode_bounded(
                200,
                Some("Application/JSON; charset=\"UTF-8\""),
                Some("identity"),
                None,
                Cursor::new(b"{}")
            )
            .is_ok()
        );
    }

    #[test]
    fn rejects_status_media_encoding_and_excess_length_without_reading() {
        for status in [201, 204, 301, 302, 401, 500] {
            assert_eq!(
                decode_bounded(status, Some("application/json"), None, None, MustNotRead)
                    .unwrap_err(),
                "UNEXPECTED_RESPONSE_STATUS"
            );
        }
        for media in [
            None,
            Some("text/html"),
            Some("application/jsonp"),
            Some("application/json, text/html"),
            Some("application/json; charset=latin1"),
            Some("application/json;"),
            Some("application/json; charset=utf-8; charset=utf-8"),
        ] {
            assert_eq!(
                decode_bounded(200, media, None, None, MustNotRead).unwrap_err(),
                "UNSUPPORTED_RESPONSE_FORMAT"
            );
        }
        assert_eq!(
            decode_bounded(
                200,
                Some("application/json"),
                Some("gzip"),
                None,
                MustNotRead
            )
            .unwrap_err(),
            "UNSUPPORTED_RESPONSE_FORMAT"
        );
        assert_eq!(
            decode_bounded(
                200,
                Some("application/json"),
                None,
                Some(MAX_RESPONSE_BYTES as u64 + 1),
                MustNotRead
            )
            .unwrap_err(),
            "RESPONSE_TOO_LARGE"
        );
    }

    #[test]
    fn enforces_limit_during_streaming_and_accepts_exact_limit() {
        let mut bytes = vec![b' '; MAX_RESPONSE_BYTES];
        bytes[..2].copy_from_slice(b"{}");
        assert!(
            decode_bounded(
                200,
                Some("application/json"),
                None,
                None,
                Cursor::new(&bytes)
            )
            .is_ok()
        );
        bytes.push(b' ');
        for length in [None, Some(2)] {
            let mut stream = Cursor::new(&bytes);
            assert_eq!(
                decode_bounded(200, Some("application/json"), None, length, &mut stream)
                    .unwrap_err(),
                "RESPONSE_TOO_LARGE"
            );
            assert_eq!(stream.position(), MAX_RESPONSE_BYTES as u64 + 1);
        }
    }

    #[test]
    fn rejects_truncated_non_json_and_invalid_utf8_without_leaking_contents() {
        assert_eq!(
            decode_bounded(
                200,
                Some("application/json"),
                None,
                Some(20),
                Cursor::new(b"{}")
            )
            .unwrap_err(),
            "RESPONSE_LENGTH_MISMATCH"
        );
        for body in [
            b"".as_slice(),
            b"private player identifier",
            b"{} trailing",
            b"\xff",
        ] {
            assert_eq!(
                decode_bounded(200, Some("application/json"), None, None, Cursor::new(body))
                    .unwrap_err(),
                "INVALID_RESPONSE_JSON"
            );
        }
    }

    #[test]
    fn stream_errors_are_static_and_partial_data_is_discarded() {
        struct FailsAfterOne(bool);
        impl Read for FailsAfterOne {
            fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
                if self.0 {
                    return Err(io::Error::other("private player identifier"));
                }
                self.0 = true;
                buffer[0] = b'{';
                Ok(1)
            }
        }
        assert_eq!(
            decode_bounded(
                200,
                Some("application/json"),
                None,
                None,
                FailsAfterOne(false)
            )
            .unwrap_err(),
            "RESPONSE_READ_FAILED"
        );
    }

    #[test]
    fn rejects_ambiguous_headers() {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.append(CONTENT_TYPE, "application/json".parse().unwrap());
        headers.append(CONTENT_TYPE, "text/html".parse().unwrap());
        assert_eq!(
            single_header(&headers, CONTENT_TYPE).unwrap_err(),
            "INVALID_RESPONSE_HEADERS"
        );
    }

    #[test]
    fn rejects_missing_malformed_or_oversized_trust() {
        for pem in [Vec::new(), b"not a certificate".to_vec(), vec![b'x'; 65537]] {
            assert!(LiveClientTransport::new(&pem).is_err());
        }
    }

    #[test]
    fn builds_with_bundled_riot_ca_without_making_a_request() {
        assert!(LiveClientTransport::new(include_bytes!("../certs/riotgames.pem")).is_ok());
    }
}
