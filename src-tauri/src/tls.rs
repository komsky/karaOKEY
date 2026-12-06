//! Self-signed TLS for the guest server's HTTPS port ("phone as a mic": `getUserMedia` only works in a
//! secure context, and a LAN IP over plain HTTP is not one).
//!
//! The certificate is generated once with `rcgen` (ECDSA P-256, `ring`) and kept in
//! `<app data>/tls/{cert.der,key.der,cert.pem}`, so phones that already accepted the warning keep
//! working after a restart. It names `karaokey.local`, `localhost` and the LAN IPv4 addresses seen at
//! generation time; no CA trusts it, so phones show a certificate warning once (Advanced -> Proceed).

use std::io;
use std::net::Ipv4Addr;
use std::path::Path;
use std::sync::Arc;

use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::ServerConfig;

const CERT: &str = "cert.der";
const KEY: &str = "key.der";
const PEM: &str = "cert.pem";

fn other<E: std::fmt::Display>(e: E) -> io::Error {
    io::Error::other(e.to_string())
}

/// The `ring` crypto provider. ring (not aws-lc-rs) keeps the Windows build free of cmake/NASM; rustls
/// deprecated its constructor only because ring lacks post-quantum key exchange, which LAN phones don't need.
#[allow(deprecated)]
pub fn provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

/// rustls server config for a DER cert + PKCS#8 key (ring provider; TLS 1.2 + 1.3).
pub fn server_config(cert: Vec<u8>, key: Vec<u8>) -> io::Result<Arc<ServerConfig>> {
    let provider = provider();
    let cfg = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(other)?
        .with_no_client_auth()
        .with_single_cert(vec![CertificateDer::from(cert)], PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key)))
        .map_err(other)?;
    Ok(Arc::new(cfg))
}

/// A fresh self-signed certificate: (cert DER, key PKCS#8 DER, cert PEM).
pub fn generate(ips: &[Ipv4Addr]) -> io::Result<(Vec<u8>, Vec<u8>, String)> {
    let mut names = vec!["karaokey.local".to_string(), "localhost".to_string(), "127.0.0.1".to_string()];
    names.extend(ips.iter().map(|ip| ip.to_string()));
    names.dedup();
    let mut params = rcgen::CertificateParams::new(names).map_err(other)?;
    params.distinguished_name = rcgen::DistinguishedName::new();
    params.distinguished_name.push(rcgen::DnType::CommonName, "KaraOKEY on this PC");
    params.distinguished_name.push(rcgen::DnType::OrganizationName, "KaraOKEY");
    let key = rcgen::KeyPair::generate().map_err(other)?;
    let cert = params.self_signed(&key).map_err(other)?;
    Ok((cert.der().to_vec(), key.serialize_der(), cert.pem()))
}

/// Load `<dir>/cert.der` + `key.der`, or generate and persist a new pair (also when the saved one is unreadable).
pub fn load_or_create(dir: &Path, ips: &[Ipv4Addr]) -> io::Result<Arc<ServerConfig>> {
    if let (Ok(c), Ok(k)) = (std::fs::read(dir.join(CERT)), std::fs::read(dir.join(KEY))) {
        if let Ok(cfg) = server_config(c, k) {
            return Ok(cfg);
        }
    }
    std::fs::create_dir_all(dir)?;
    let (c, k, pem) = generate(ips)?;
    std::fs::write(dir.join(KEY), &k)?;
    std::fs::write(dir.join(CERT), &c)?;
    let _ = std::fs::write(dir.join(PEM), pem);
    server_config(c, k)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cert_is_generated_once_and_reused() {
        let dir = std::env::temp_dir().join(format!("karaokey-tls-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        load_or_create(&dir, &[Ipv4Addr::new(192, 168, 1, 23)]).expect("create");
        let first = std::fs::read(dir.join(CERT)).unwrap();
        assert!(std::fs::read_to_string(dir.join(PEM)).unwrap().contains("BEGIN CERTIFICATE"));
        load_or_create(&dir, &[]).expect("load");
        assert_eq!(std::fs::read(dir.join(CERT)).unwrap(), first, "persisted cert is reused");
        // a corrupt pair is replaced
        std::fs::write(dir.join(KEY), b"junk").unwrap();
        load_or_create(&dir, &[]).expect("regenerate");
        assert_ne!(std::fs::read(dir.join(CERT)).unwrap(), first);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
