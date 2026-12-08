//! `rowtrail` binary: starts the local server on 127.0.0.1 and opens the browser.
mod launch;

use rowtrail_server::{Config, State, Token, app};
use std::{
    net::{Ipv4Addr, SocketAddr},
    process::ExitCode,
    sync::Arc,
};

const USAGE: &str = "\
Usage: rowtrail [OPTIONS]

Read-only visual explorer for relational databases. Serves the UI on 127.0.0.1.

Options:
  --port <PORT>      Listen on this port (default: a random free port)
  --no-open          Do not open the browser
  --connect <URL>    Open a connection at startup, e.g. sqlite:///abs/path.db (repeatable)
  --dev-cors         Development: also accept the Vite dev server origin (port 5173)
  -V, --version      Print the version
  -h, --help         Print this help

Environment:
  ROWTRAIL_DEV_TOKEN  Development: use this token instead of a random one";

fn version_line() -> String {
    format!("rowtrail {}", rowtrail_core::VERSION)
}

#[derive(Debug, Default, PartialEq)]
struct Args {
    port: u16,
    open: bool,
    connect: Vec<String>,
    dev_cors: bool,
}

#[derive(Debug, PartialEq)]
enum Cli {
    Run(Args),
    Help,
    Version,
}

fn parse(args: impl IntoIterator<Item = String>) -> Result<Cli, String> {
    let mut parsed = Args {
        open: true,
        ..Args::default()
    };
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        let (flag, inline) = match arg.split_once('=') {
            Some((flag, value)) if flag.starts_with("--") => {
                (flag.to_owned(), Some(value.to_owned()))
            }
            _ => (arg.clone(), None),
        };
        let mut value = |name: &str| {
            inline
                .clone()
                .or_else(|| args.next())
                .ok_or_else(|| format!("{name} needs a value"))
        };
        match flag.as_str() {
            "-h" | "--help" => return Ok(Cli::Help),
            "-V" | "--version" => return Ok(Cli::Version),
            "--port" => {
                parsed.port = value("--port")?
                    .parse()
                    .map_err(|_| "--port must be a number from 0 to 65535".to_owned())?;
            }
            "--connect" => parsed.connect.push(value("--connect")?),
            "--no-open" if inline.is_none() => parsed.open = false,
            "--dev-cors" if inline.is_none() => parsed.dev_cors = true,
            _ => return Err(format!("unknown argument `{flag}`")),
        }
    }
    Ok(Cli::Run(parsed))
}

/// Resolves on Ctrl+C, and on Unix also on SIGTERM, so the server shuts down and removes the
/// browser redirect file. SIGHUP keeps its default, so `nohup` still works.
async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let terminate = async {
            match signal(SignalKind::terminate()) {
                Ok(mut stream) => {
                    stream.recv().await;
                }
                Err(_) => std::future::pending().await,
            }
        };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            () = terminate => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

async fn run(args: Args) -> ExitCode {
    let token = match std::env::var("ROWTRAIL_DEV_TOKEN") {
        Ok(value) => match Token::fixed(value) {
            Some(token) => {
                eprintln!("rowtrail: using the fixed development token from ROWTRAIL_DEV_TOKEN");
                token
            }
            None => {
                eprintln!("rowtrail: ROWTRAIL_DEV_TOKEN must be a nonempty header-safe value");
                return ExitCode::from(2);
            }
        },
        Err(_) => match Token::random() {
            Ok(token) => token,
            Err(e) => {
                eprintln!("rowtrail: cannot generate a token: {e}");
                return ExitCode::FAILURE;
            }
        },
    };
    let listener =
        match tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, args.port)))
            .await
        {
            Ok(listener) => listener,
            Err(e) => {
                eprintln!("rowtrail: cannot listen on 127.0.0.1:{}: {e}", args.port);
                return ExitCode::FAILURE;
            }
        };
    let port = match listener.local_addr() {
        Ok(addr) => addr.port(),
        Err(e) => {
            eprintln!("rowtrail: cannot read the listening port: {e}");
            return ExitCode::FAILURE;
        }
    };
    let state = Arc::new(State::default());
    for (n, url) in args.connect.iter().enumerate() {
        // The URL may hold a password, so errors name the flag's position instead.
        match state.add(url, None).await {
            Ok(info) => println!(
                "Connected {} ({}): {} tables",
                info.id, info.database, info.entity_count
            ),
            Err(e) => {
                eprintln!("rowtrail: --connect #{}: {}: {e}", n + 1, e.code());
                return ExitCode::FAILURE;
            }
        }
    }
    let url = format!("http://127.0.0.1:{port}/#token={}", token.as_str());
    println!("{} is running at http://127.0.0.1:{port}/", version_line());
    println!("Open: {url}");
    // Removes the redirect file when `run` returns.
    let _redirect = if args.open {
        println!("Opening your browser. If Rowtrail does not load, open the link above.");
        launch::open_browser(&url)
    } else {
        None
    };
    let config = Config {
        port,
        token,
        dev_cors: args.dev_cors,
    };
    let served = axum::serve(listener, app(config, state))
        .with_graceful_shutdown(shutdown_signal())
        .await;
    match served {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("rowtrail: server error: {e}");
            ExitCode::FAILURE
        }
    }
}

fn main() -> ExitCode {
    let args = match parse(std::env::args().skip(1)) {
        Ok(Cli::Run(args)) => args,
        Ok(Cli::Help) => {
            println!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        Ok(Cli::Version) => {
            println!("{}", version_line());
            return ExitCode::SUCCESS;
        }
        Err(message) => {
            eprintln!("rowtrail: {message}\n\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    match tokio::runtime::Runtime::new() {
        Ok(runtime) => runtime.block_on(run(args)),
        Err(e) => {
            eprintln!("rowtrail: cannot start the runtime: {e}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Result<Cli, String> {
        parse(list.iter().map(|s| s.to_string()))
    }

    #[test]
    fn version_line_uses_core_version() {
        assert_eq!(
            version_line(),
            format!("rowtrail {}", rowtrail_core::VERSION)
        );
    }

    #[test]
    fn parses_every_flag_and_repeated_connections() {
        assert_eq!(
            args(&[
                "--port",
                "7777",
                "--no-open",
                "--connect",
                "sqlite:///a.db",
                "--connect=sqlite://b.db",
                "--dev-cors"
            ]),
            Ok(Cli::Run(Args {
                port: 7777,
                open: false,
                connect: vec!["sqlite:///a.db".into(), "sqlite://b.db".into()],
                dev_cors: true,
            }))
        );
        assert_eq!(
            args(&[]),
            Ok(Cli::Run(Args {
                open: true,
                ..Args::default()
            }))
        );
        assert_eq!(args(&["--port=0", "-V"]), Ok(Cli::Version));
    }

    #[test]
    fn rejects_bad_values_and_unknown_flags() {
        for bad in [
            &["--port"][..],
            &["--port", "70000"],
            &["--no-open=1"],
            &["--verbose"],
            &["--connect"],
        ] {
            assert!(args(bad).is_err(), "{bad:?}");
        }
    }
}
