//! The `rowtrail` binary on a real socket.
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpStream,
    process::{Command, Stdio},
};

fn http(port: u16, request: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.write_all(request.as_bytes()).unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    response
}

#[test]
fn serves_on_loopback_and_prints_the_token_link() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_rowtrail"))
        .args(["--no-open", "--port", "0"])
        .env_remove("ROWTRAIL_DEV_TOKEN")
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let link = lines
        .find_map(|line| line.unwrap().strip_prefix("Open: ").map(str::to_owned))
        .unwrap();
    let rest = link.strip_prefix("http://127.0.0.1:").unwrap();
    let (port, token) = rest.split_once("/#token=").unwrap();
    let port: u16 = port.parse().unwrap();
    assert_eq!(token.len(), 64);
    assert!(token.bytes().all(|b| b.is_ascii_hexdigit()));

    let health = http(
        port,
        &format!("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"),
    );
    assert!(health.starts_with("HTTP/1.1 200"), "{health}");
    let list = http(
        port,
        &format!(
            "GET /api/connections HTTP/1.1\r\nHost: localhost:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
        ),
    );
    assert!(
        list.starts_with("HTTP/1.1 200") && list.ends_with("[]"),
        "{list}"
    );
    child.kill().unwrap();
    child.wait().unwrap();
}

#[test]
fn startup_connection_errors_never_print_the_url() {
    let output = Command::new(env!("CARGO_BIN_EXE_rowtrail"))
        .args([
            "--no-open",
            "--connect",
            "mysql://reader:hunter2@db.example/app",
        ])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(1));
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert!(stderr.contains("--connect #1: unsupported_url"), "{stderr}");
    assert!(
        !stderr.contains("hunter2") && !stderr.contains("db.example"),
        "{stderr}"
    );
    assert!(output.stdout.is_empty());
}

/// Runs the binary with a fake browser opener first on `PATH` and a private temp directory.
#[cfg(unix)]
mod launch {
    use super::http;
    use std::{
        fs,
        io::{BufRead, BufReader},
        os::unix::fs::PermissionsExt,
        path::{Path, PathBuf},
        process::{Child, ChildStderr, Command, Stdio},
        sync::mpsc,
        thread,
        time::{Duration, Instant},
    };

    const OPENER: &str = if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };

    struct Run {
        child: Child,
        stderr: BufReader<ChildStderr>,
        port: u16,
        link: String,
        tmp: PathBuf,
        out: PathBuf,
        _root: tempfile::TempDir,
    }

    /// `opener` is the fake opener's shell body; `None` leaves no opener on `PATH`.
    fn start(opener: Option<&str>, args: &[&str]) -> Run {
        let root = tempfile::tempdir().unwrap();
        let (bin, tmp, out) = (
            root.path().join("bin"),
            root.path().join("tmp"),
            root.path().join("out"),
        );
        for dir in [&bin, &tmp, &out] {
            fs::create_dir(dir).unwrap();
        }
        let mut path = bin.clone().into_os_string();
        if let Some(body) = opener {
            let script = bin.join(OPENER);
            fs::write(&script, format!("#!/bin/sh\n{body}\n")).unwrap();
            fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
            path.push(":/usr/bin:/bin");
        }
        let mut child = Command::new(env!("CARGO_BIN_EXE_rowtrail"))
            .args(["--port", "0"])
            .args(args)
            .env_remove("ROWTRAIL_DEV_TOKEN")
            .env("PATH", path)
            .env("TMPDIR", &tmp)
            .env("OUT", &out)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let link = lines
            .find_map(|line| line.unwrap().strip_prefix("Open: ").map(str::to_owned))
            .unwrap();
        let port = link["http://127.0.0.1:".len()..]
            .split_once('/')
            .unwrap()
            .0
            .parse()
            .unwrap();
        let health = http(
            port,
            &format!(
                "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
            ),
        );
        assert!(health.starts_with("HTTP/1.1 200"), "{health}");
        Run {
            stderr: BufReader::new(child.stderr.take().unwrap()),
            child,
            port,
            link,
            tmp,
            out,
            _root: root,
        }
    }

    fn wait_for(file: &Path) -> Vec<u8> {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Ok(bytes) = fs::read(file) {
                return bytes;
            }
            assert!(
                Instant::now() < deadline,
                "{} never appeared",
                file.display()
            );
            thread::sleep(Duration::from_millis(20));
        }
    }

    fn entries(dir: &Path) -> Vec<PathBuf> {
        fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect()
    }

    #[test]
    fn opens_an_owner_only_redirect_and_removes_it_on_sigterm() {
        let mut run = start(
            Some(r#"printf '%s\n' "$@" > "$OUT/args.part" && mv "$OUT/args.part" "$OUT/args""#),
            &[],
        );
        let token = run.link.split_once("#token=").unwrap().1.to_owned();
        let args = String::from_utf8(wait_for(&run.out.join("args"))).unwrap();
        let file = PathBuf::from(args.strip_suffix('\n').unwrap());
        assert!(!args.contains(&token), "{args}");
        assert_eq!(
            file.file_name().unwrap(),
            "open.html",
            "one argument: {args}"
        );
        let dir = file.parent().unwrap();
        assert_eq!(entries(&run.tmp), [dir]);
        let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode(dir), mode(&file)), (0o700, 0o600));
        let page = fs::read_to_string(&file).unwrap();
        assert!(
            page.contains(&format!("content=\"0;url={}\"", run.link)),
            "{page}"
        );

        let killed = Command::new("kill")
            .args(["-TERM", &run.child.id().to_string()])
            .status()
            .unwrap();
        assert!(killed.success());
        assert!(run.child.wait().unwrap().success());
        assert!(entries(&run.tmp).is_empty());
    }

    #[test]
    fn a_failed_launch_keeps_the_printed_link_and_the_server() {
        for (opener, reason) in [
            (Some("exit 3"), "(opener exit status: 3)"),
            (None, "No such file"),
        ] {
            let mut run = start(opener, &[]);
            let (sender, lines) = mpsc::channel();
            let mut stderr = run.stderr;
            thread::spawn(move || {
                let mut line = String::new();
                let _ = stderr.read_line(&mut line);
                let _ = sender.send(line);
            });
            let line = lines.recv_timeout(Duration::from_secs(10)).unwrap();
            assert!(
                line.contains("could not open a browser") && line.contains(reason),
                "{line}"
            );
            let token = run.link.split_once("#token=").unwrap().1;
            let port = run.port;
            let list = http(
                port,
                &format!(
                    "GET /api/connections HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
                ),
            );
            assert!(list.starts_with("HTTP/1.1 200"), "{list}");
            run.child.kill().unwrap();
            run.child.wait().unwrap();
        }
    }

    #[test]
    fn no_open_writes_no_redirect_and_runs_no_opener() {
        let mut run = start(Some(r#"touch "$OUT/opened""#), &["--no-open"]);
        // The redirect is written before the server accepts requests, which `start` waited for.
        assert!(entries(&run.tmp).is_empty());
        thread::sleep(Duration::from_millis(300));
        assert!(entries(&run.out).is_empty());
        run.child.kill().unwrap();
        run.child.wait().unwrap();
    }
}
