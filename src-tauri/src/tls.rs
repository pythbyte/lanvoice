//! TLS client configuration that pins the exact server certificate by its
//! SHA-256 fingerprint. Used for `https://` file downloads: the fingerprint
//! travels inside the file offer over the signaling channel, so no public
//! CA — and no signaling TLS — is involved on a LAN.

use rustls::{
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::WebPkiSupportedAlgorithms,
    pki_types::{CertificateDer, ServerName, UnixTime},
    ClientConfig, DigitallySignedStruct, Error, SignatureScheme,
};
use std::sync::Arc;

/// Normalize a user-supplied fingerprint: strip separators/whitespace,
/// lowercase. Returns `None` unless the result is exactly 64 hex chars.
pub fn normalize_fingerprint(input: &str) -> Option<String> {
    let cleaned: String = input
        .chars()
        .filter(|c| !c.is_whitespace() && *c != ':' && *c != '-' && *c != '_')
        .collect::<String>()
        .to_ascii_lowercase();
    if cleaned.len() == 64 && cleaned.chars().all(|c| c.is_ascii_hexdigit()) {
        Some(cleaned)
    } else {
        None
    }
}

#[derive(Debug)]
struct FingerprintVerifier {
    expected: String,
    supported: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for FingerprintVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        let actual = server::sha256_hex(end_entity.as_ref());
        // Both values are fixed-length lowercase hex; compare without early
        // exit so the check does not leak the matching prefix length.
        let mut diff = 0u8;
        for (a, b) in actual.bytes().zip(self.expected.bytes()) {
            diff |= a ^ b;
        }
        if actual.len() == self.expected.len() && diff == 0 {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(Error::General(
                "отпечаток сертификата сервера не совпадает".into(),
            ))
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.supported)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.supported)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.supported.supported_schemes()
    }
}

/// Build a TLS client config that only trusts the certificate whose SHA-256
/// fingerprint is `fingerprint`. The fingerprint is validated first.
pub fn client_config(fingerprint: &str) -> Result<Arc<ClientConfig>, String> {
    let expected = normalize_fingerprint(fingerprint)
        .ok_or_else(|| "Некорректный отпечаток сертификата (нужно 64 hex-символа)".to_string())?;
    // The ring provider is deprecated in favour of one with post-quantum
    // key exchange; for a LAN with pinned self-signed certs ring suffices.
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    // Other TLS users in the process (reqwest, axum-server) consult the
    // process-default provider and panic if none is installed and several
    // backends are linked. Install ours once; errors mean another is set.
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let _ = (*provider).clone().install_default();
    });
    let verifier = FingerprintVerifier {
        expected,
        supported: provider.signature_verification_algorithms,
    };
    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(verifier))
        .with_no_client_auth();
    Ok(Arc::new(config))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_accepts_common_formats() {
        let plain = "a".repeat(64);
        assert_eq!(
            normalize_fingerprint(&plain).as_deref(),
            Some(plain.as_str())
        );
        let upper = "A".repeat(64);
        assert_eq!(
            normalize_fingerprint(&upper).as_deref(),
            Some("a".repeat(64).as_str())
        );
        let colon = format!("{}:{}", "ab".repeat(16), "cd".repeat(16));
        assert_eq!(normalize_fingerprint(&colon).unwrap().len(), 64);
        let spaced = format!("  {}  ", "e".repeat(64));
        assert!(normalize_fingerprint(&spaced).is_some());
    }

    #[test]
    fn normalize_rejects_garbage() {
        assert_eq!(normalize_fingerprint(""), None);
        assert_eq!(normalize_fingerprint(&"a".repeat(63)), None);
        assert_eq!(normalize_fingerprint(&"a".repeat(65)), None);
        assert_eq!(normalize_fingerprint(&"g".repeat(64)), None);
        assert_eq!(normalize_fingerprint("не отпечаток"), None);
    }
}
