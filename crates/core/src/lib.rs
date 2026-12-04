//! Rowtrail core: pure logic with no HTTP.
//!
//! This crate will hold the data-source adapters, the read-only SQL guard, the schema model,
//! relation inference, query generation and value search (see `docs/ARCHITECTURE.md`).
//! It is a skeleton for now; real logic lands in milestone M1.

/// Version of the Rowtrail core library.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_is_semver_like() {
        assert_eq!(
            VERSION.split('.').count(),
            3,
            "unexpected version {VERSION}"
        );
    }
}
