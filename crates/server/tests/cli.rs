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
