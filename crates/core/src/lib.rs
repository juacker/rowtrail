//! Rowtrail core: pure logic with no HTTP.
mod datetime;
pub mod explore;
pub mod infer;
pub mod query;
pub mod readonly;
pub mod row;
pub mod schema;
pub mod search;
pub mod source;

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
