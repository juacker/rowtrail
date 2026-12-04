//! `rowtrail` binary: local web server (axum), auth and embedded UI assets.
//!
//! Skeleton for now; the HTTP server and API (see `docs/API.md`) land in milestone M1.

use std::process::ExitCode;

fn version_line() -> String {
    format!("rowtrail {}", rowtrail_core::VERSION)
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--version" | "-V") => {
            println!("{}", version_line());
            ExitCode::SUCCESS
        }
        Some(other) => {
            eprintln!("rowtrail: unknown argument `{other}` (only --version is supported yet)");
            ExitCode::from(2)
        }
        None => {
            println!(
                "{} (skeleton: the server arrives in milestone M1)",
                version_line()
            );
            ExitCode::SUCCESS
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_line_uses_core_version() {
        assert_eq!(
            version_line(),
            format!("rowtrail {}", rowtrail_core::VERSION)
        );
    }
}
