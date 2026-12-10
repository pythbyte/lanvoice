//! App-version groundwork for update notifications (see ACCOUNTS.md).
//!
//! The signaling server learns the client's version from the optional
//! `client_version` field on host/join/presence messages, compares it
//! against the operator-configured latest/minimum versions, and pushes an
//! `update_available` message to that one socket when it is behind.
//! `GET /version` exposes the same facts for clients that only want to
//! poll on startup. Empty `LATEST_VERSION` disables the feature entirely
//! (old behaviour), so this is safe to deploy before any release exists.

/// Parse a dotted version into numeric components. Non-numeric suffixes
/// (`0.4.0-beta2`, `0.4.0+build`) are ignored: each component contributes
/// its leading digit run (missing/empty components count as 0).
pub fn parse_version(s: &str) -> Vec<u64> {
    s.trim()
        .trim_start_matches('v')
        .split('.')
        .map(|part| {
            let digits: String = part.chars().take_while(|c| c.is_ascii_digit()).collect();
            digits.parse().unwrap_or(0)
        })
        .collect()
}

/// -1/0/1 comparison with zero-padding of the shorter side.
pub fn compare_versions(a: &str, b: &str) -> std::cmp::Ordering {
    let pa = parse_version(a);
    let pb = parse_version(b);
    let n = pa.len().max(pb.len());
    for i in 0..n {
        let ord = pa.get(i).copied().unwrap_or(0).cmp(&pb.get(i).copied().unwrap_or(0));
        if ord != std::cmp::Ordering::Equal {
            return ord;
        }
    }
    std::cmp::Ordering::Equal
}

/// Whether `client` is older than `latest` (empty latest = feature off).
pub fn is_outdated(client: &str, latest: &str) -> bool {
    !latest.trim().is_empty()
        && compare_versions(client, latest) == std::cmp::Ordering::Less
}

/// Whether `client` is below the minimum supported version (force update).
pub fn is_below_minimum(client: &str, minimum: &str) -> bool {
    !minimum.trim().is_empty()
        && compare_versions(client, minimum) == std::cmp::Ordering::Less
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_parsing_ignores_suffixes() {
        assert_eq!(parse_version("0.3.0"), vec![0, 3, 0]);
        assert_eq!(parse_version("v1.2"), vec![1, 2]);
        assert_eq!(parse_version("0.4.0-beta2"), vec![0, 4, 0]);
        assert_eq!(parse_version(""), vec![0]);
    }

    #[test]
    fn version_ordering() {
        use std::cmp::Ordering::*;
        assert_eq!(compare_versions("0.3.0", "0.3.0"), Equal);
        assert_eq!(compare_versions("0.3", "0.3.0"), Equal);
        assert_eq!(compare_versions("0.3.0", "0.4.0"), Less);
        assert_eq!(compare_versions("1.0.0", "0.9.9"), Greater);
        assert_eq!(compare_versions("0.10.0", "0.9.0"), Greater);
        assert!(is_outdated("0.3.0", "0.4.0"));
        assert!(!is_outdated("0.4.0", "0.4.0"));
        assert!(!is_outdated("0.3.0", ""));
        assert!(is_below_minimum("0.2.0", "0.3.0"));
        assert!(!is_below_minimum("0.3.0", "0.3.0"));
    }
}
