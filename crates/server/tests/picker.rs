//! Picker lifecycle over HTTP and a private session bus, without a desktop.
#![cfg(target_os = "linux")]

use rowtrail_server::{Config, State, Token, app};
use std::{collections::HashMap, env, process::Command, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{mpsc, oneshot},
    time,
};
use zbus::{
    Connection, OwnedObjectPath, OwnedVariant,
    connection::Builder,
    fdo::{RequestNameFlags, RequestNameReply},
    interface,
    message::Header,
    object_server::ResponseDispatchNotifier,
};

const PORTAL: &str = "org.freedesktop.portal.Desktop";
const DESKTOP: &str = "/org/freedesktop/portal/desktop";

struct Open {
    expected: String,
    reply: oneshot::Sender<ResponseDispatchNotifier<OwnedObjectPath>>,
}

struct Chooser(mpsc::UnboundedSender<Open>);

#[interface(name = "org.freedesktop.portal.FileChooser")]
impl Chooser {
    async fn open_file(
        &self,
        _parent: &str,
        _title: &str,
        mut options: HashMap<String, OwnedVariant>,
        #[zbus(header)] header: Header<'_>,
    ) -> ResponseDispatchNotifier<OwnedObjectPath> {
        let token = String::try_from(options.remove("handle_token").unwrap()).unwrap();
        let sender = header.sender().unwrap().as_str()[1..].replace('.', "_");
        let expected = format!("{DESKTOP}/request/{sender}/{token}");
        let (reply, result) = oneshot::channel();
        self.0.send(Open { expected, reply }).unwrap();
        result.await.unwrap()
    }
}

struct Close {
    destination: String,
    path: String,
    reply: oneshot::Sender<()>,
}

struct Requests(mpsc::UnboundedSender<Close>);

#[interface(name = "org.freedesktop.portal.Request")]
impl Requests {
    async fn close(&self, #[zbus(header)] header: Header<'_>) {
        let (reply, result) = oneshot::channel();
        let path = header.path().unwrap().to_string();
        let destination = header.destination().unwrap().to_string();
        self.0
            .send(Close {
                path,
                destination,
                reply,
            })
            .unwrap();
        result.await.unwrap();
    }
}

async fn pick(port: u16) -> TcpStream {
    let mut socket = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let request = format!(
        "POST /api/connections/pick-sqlite HTTP/1.1\r\nHost: localhost:{port}\r\nAuthorization: Bearer picker-test\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"
    );
    socket.write_all(request.as_bytes()).await.unwrap();
    socket
}

async fn assert_error(mut socket: TcpStream, status: u16, code: &str) {
    let mut response = String::new();
    socket.read_to_string(&mut response).await.unwrap();
    assert!(
        response.starts_with(&format!("HTTP/1.1 {status} ")),
        "{response}"
    );
    let (_, body) = response.split_once("\r\n\r\n").unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(body).unwrap()["error"]["code"],
        code
    );
}

async fn handle(opened: &mut mpsc::UnboundedReceiver<Open>, mismatch: bool) -> String {
    opened.recv().await.unwrap().respond(mismatch).await
}

impl Open {
    async fn respond(self, mismatch: bool) -> String {
        let path = if mismatch {
            format!("{}_actual", self.expected)
        } else {
            self.expected
        };
        let (response, dispatched) =
            ResponseDispatchNotifier::new(path.clone().try_into().unwrap());
        self.reply.send(response).unwrap();
        dispatched.await;
        path
    }
}

async fn acknowledge_close(
    closed: &mut mpsc::UnboundedReceiver<Close>,
    client: &TcpStream,
    path: &str,
) {
    tokio::select! {
        close = closed.recv() => {
            let close = close.unwrap();
            assert_eq!(close.path, path, "close the returned handle");
            assert!(close.destination.starts_with(':'), "Close must target a unique name");
            close.reply.send(()).unwrap();
        }
        _ = client.readable() => panic!("HTTP response before Close for {path}"),
    }
}

async fn stand_in() -> (
    Connection,
    mpsc::UnboundedReceiver<Open>,
    mpsc::UnboundedReceiver<Close>,
) {
    let (opens, opened) = mpsc::unbounded_channel();
    let (closes, closed) = mpsc::unbounded_channel();
    let portal = Builder::session()
        .serve_at(DESKTOP, Chooser(opens))
        .serve_at_fallback(format!("{DESKTOP}/request"), Requests(closes))
        .build()
        .await
        .unwrap();

    (portal, opened, closed)
}

async fn lifecycle() {
    let (mut portal, mut opened, mut closed) = stand_in().await;
    portal.request_name(PORTAL).await.unwrap();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let state = Arc::new(State::default());
    let config = Config {
        port,
        token: Token::fixed("picker-test".into()).unwrap(),
        dev_cors: false,
    };
    tokio::spawn(axum::serve(listener, app(config, state.clone())).into_future());

    let client = pick(port).await;
    let path = handle(&mut opened, true).await;
    acknowledge_close(&mut closed, &client, &path).await;
    assert_error(client, 503, "picker_unavailable").await;

    let client = pick(port).await;
    let path = handle(&mut opened, false).await;
    assert_error(pick(port).await, 409, "picker_busy").await;
    // Jump over the real deadline after OpenFile, then use real time for bus I/O.
    time::pause();
    time::advance(Duration::from_secs(120)).await;
    time::resume();
    acknowledge_close(&mut closed, &client, &path).await;
    assert_error(client, 504, "picker_timeout").await;

    for before_reply in [true, false] {
        let (successor, successor_opened, mut successor_closed) = stand_in().await;
        assert_eq!(
            successor
                .request_name_with_flags(PORTAL, RequestNameFlags::empty())
                .await
                .unwrap(),
            RequestNameReply::InQueue
        );
        let client = pick(port).await;
        let open = opened.recv().await.unwrap();
        let path = open.expected.clone();
        let pending = if before_reply {
            Some(open)
        } else {
            open.respond(false).await;
            None
        };
        portal.release_name(PORTAL).await.unwrap();
        time::timeout(Duration::from_secs(3), async {
            tokio::select! {
                () = acknowledge_close(&mut closed, &client, &path) => (),
                _ = successor_closed.recv() => panic!("Close reached the successor"),
            }
            assert_error(client, 503, "picker_unavailable").await;
        })
        .await
        .expect("queued owner replacement must interrupt the picker");
        if let Some(open) = pending {
            open.respond(false).await;
        }
        (portal, opened, closed) = (successor, successor_opened, successor_closed);
    }

    let client = pick(port).await;
    let pending = opened.recv().await.unwrap();
    portal.release_name(PORTAL).await.unwrap();
    time::timeout(Duration::from_secs(3), async {
        acknowledge_close(&mut closed, &client, &pending.expected).await;
        assert_error(client, 503, "picker_unavailable").await;
    })
    .await
    .expect("portal name loss must interrupt a pending OpenFile reply");
    pending.respond(false).await;
    portal.request_name(PORTAL).await.unwrap();

    let client = pick(port).await;
    let path = handle(&mut opened, false).await;
    portal.release_name(PORTAL).await.unwrap();
    acknowledge_close(&mut closed, &client, &path).await;
    assert_error(client, 503, "picker_unavailable").await;
    portal.request_name(PORTAL).await.unwrap();

    let client = pick(port).await;
    let path = handle(&mut opened, false).await;
    drop(client);
    let close = closed.recv().await.unwrap();
    assert_eq!(close.path, path, "close on HTTP disconnect");
    let competing = pick(port).await;
    tokio::select! {
        _ = opened.recv() => panic!("a competing picker opened before Close completed"),
        () = assert_error(competing, 409, "picker_busy") => (),
    }
    close.reply.send(()).unwrap();

    // The Close reply may still be in flight when the next HTTP request arrives.
    let (client, path) = loop {
        let client = pick(port).await;
        tokio::select! {
            path = handle(&mut opened, false) => break (client, path),
            _ = client.readable() => assert_error(client, 409, "picker_busy").await,
        }
    };
    state.stop_picker();
    acknowledge_close(&mut closed, &client, &path).await;
    assert_error(client, 503, "picker_unavailable").await;
}

#[tokio::test]
async fn picker_lifecycle() {
    // Isolate both the app and the portal service from the user's session bus.
    if let Ok(address) = env::var("ROWTRAIL_PRIVATE_PICKER_TEST") {
        assert_eq!(
            env::var("DBUS_SESSION_BUS_ADDRESS")
                .unwrap()
                .split(',')
                .next(),
            Some(address.as_str())
        );
        // This bound includes the 120 seconds deliberately advanced inside the test.
        time::timeout(Duration::from_secs(135), lifecycle())
            .await
            .expect("picker lifecycle stalled");
    } else {
        let dir = tempfile::tempdir().unwrap();
        let address = format!(
            "unix:abstract=rowtrail-picker-{:016x}",
            getrandom::u64().unwrap()
        );
        let config = dir.path().join("bus.conf");
        // Omit service directories so losing the name cannot activate a host desktop portal.
        std::fs::write(
            &config,
            format!(
                r#"<busconfig><type>session</type><listen>{address}</listen>
            <policy context="default"><allow own="*"/><allow send_destination="*"/>
            <allow receive_sender="*"/></policy></busconfig>"#
            ),
        )
        .unwrap();
        let status = Command::new("dbus-run-session")
            .arg("--config-file")
            .arg(config)
            .arg("--")
            .arg(env::current_exe().unwrap())
            .args(["--exact", "picker_lifecycle", "--nocapture"])
            .env("ROWTRAIL_PRIVATE_PICKER_TEST", address)
            .env("DISPLAY", ":test")
            .status()
            .unwrap();
        assert!(status.success());
    }
}
