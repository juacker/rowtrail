//! `rowtrail` binary: starts the local server on 127.0.0.1 and opens the browser.
mod launch;

use rowtrail_server::{Config, State, Token, app};
use std::{
    future::IntoFuture,
    net::{Ipv4Addr, SocketAddr},
    process::ExitCode,
    sync::Arc,
    time::Duration,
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

/// How long a stopping server waits for requests in flight.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(3);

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

/// The signals that stop the server gracefully, so it removes the browser redirect file.
/// They are registered before the launch starts, so none of them can skip that cleanup.
#[cfg(unix)]
struct Stop {
    interrupt: Option<tokio::signal::unix::Signal>,
    terminate: Option<tokio::signal::unix::Signal>,
    hangup: Option<tokio::signal::unix::Signal>,
}

#[cfg(unix)]
impl Stop {
    fn register() -> Self {
        use tokio::signal::unix::{SignalKind, signal};
        Self {
            interrupt: signal(SignalKind::interrupt()).ok(),
            terminate: signal(SignalKind::terminate()).ok(),
            // Handling SIGHUP replaces an inherited "ignore" (`nohup`), so only take it over
            // when it is known to have its default action.
            hangup: hangup_has_default_action()
                .then(|| signal(SignalKind::hangup()).ok())
                .flatten(),
        }
    }

    async fn wait(&mut self) {
        async fn recv(signal: &mut Option<tokio::signal::unix::Signal>) {
            match signal {
                Some(signal) => {
                    signal.recv().await;
                }
                None => std::future::pending().await,
            }
        }
        tokio::select! {
            () = recv(&mut self.interrupt) => {}
            () = recv(&mut self.terminate) => {}
            () = recv(&mut self.hangup) => {}
        }
    }
}

/// Whether SIGHUP is not ignored. False when unknown: Linux without a readable `/proc` then
/// leaves the redirect file behind on a hangup, as no safe query of the disposition exists.
#[cfg(unix)]
fn hangup_has_default_action() -> bool {
    ignored_by_proc()
        .or_else(ignored_by_ps)
        .is_some_and(|ignored| ignored & 1 == 0)
}

/// The mask of ignored signals, where bit 0 is SIGHUP.
#[cfg(unix)]
fn ignored_by_proc() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let mask = status.lines().find_map(|l| l.strip_prefix("SigIgn:"))?;
    u64::from_str_radix(mask.trim(), 16).ok()
}

/// The same mask from `ps`, for systems without procfs such as macOS.
#[cfg(unix)]
fn ignored_by_ps() -> Option<u64> {
    let output = launch::command("/bin/ps")
        .args(["-o", "ignored=", "-p", &std::process::id().to_string()])
        .output()
        .ok()?;
    let mask = String::from_utf8(output.stdout).ok()?;
    output.status.success().then_some(())?;
    u64::from_str_radix(mask.trim(), 16).ok()
}

/// Ctrl+C, Ctrl+Break and closing the console window, which Windows otherwise answers by
/// ending the process without cleanup. Each is registered on creation, before the launch.
#[cfg(windows)]
struct Stop {
    ctrl_c: Option<tokio::signal::windows::CtrlC>,
    ctrl_break: Option<tokio::signal::windows::CtrlBreak>,
    close: Option<tokio::signal::windows::CtrlClose>,
}

#[cfg(windows)]
impl Stop {
    fn register() -> Self {
        use tokio::signal::windows::{ctrl_break, ctrl_c, ctrl_close};
        Self {
            ctrl_c: ctrl_c().ok(),
            ctrl_break: ctrl_break().ok(),
            // Windows ends the process when the handler returns, or 5 s later by default
            // (`SPI_GETHUNGAPPTIMEOUT`). Tokio's handler never returns, and the shutdown
            // removes the redirect within `SHUTDOWN_GRACE`.
            close: ctrl_close().ok(),
        }
    }

    async fn wait(&mut self) {
        tokio::select! {
            Some(()) = async { self.ctrl_c.as_mut()?.recv().await } => {}
            Some(()) = async { self.ctrl_break.as_mut()?.recv().await } => {}
            Some(()) = async { self.close.as_mut()?.recv().await } => {}
            else => std::future::pending().await,
        }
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
    // Outlives the launch below, so a second stop signal during the shutdown is absorbed
    // rather than ending the process before the redirect file is removed.
    let mut stop = Stop::register();
    // Removes the redirect file when `run` returns.
    let _launch = args.open.then(|| launch::open_browser(&url));
    let config = Config {
        port,
        token,
        dev_cors: args.dev_cors,
    };
    let (stopping, stopped) = tokio::sync::oneshot::channel::<()>();
    let serve = axum::serve(listener, app(config, state))
        .with_graceful_shutdown(async move {
            let _ = stopped.await;
        })
        .into_future();
    // In-flight requests get a short grace period; a stalled client cannot hold the server.
    let served = tokio::select! {
        served = serve => served,
        () = async {
            stop.wait().await;
            let _ = stopping.send(());
            tokio::time::sleep(SHUTDOWN_GRACE).await;
        } => Ok(()),
    };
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
        Ok(runtime) => {
            let code = runtime.block_on(run(args));
            // Tasks of connections cut off after the grace period end here too.
            runtime.shutdown_timeout(SHUTDOWN_GRACE);
            code
        }
        Err(e) => {
            eprintln!("rowtrail: cannot start the runtime: {e}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn ps_reports_the_same_hangup_disposition_as_proc() {
        let (proc, ps) = (ignored_by_proc().unwrap(), ignored_by_ps().unwrap());
        assert_eq!(proc & 1, ps & 1, "{proc:x} {ps:x}");
    }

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
