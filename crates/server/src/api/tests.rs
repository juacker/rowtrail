use super::*;
use axum::{body, http::Request};
use std::{
    io::{BufRead, BufReader},
    path::Path,
    process::{Command, Stdio},
};
use tower::ServiceExt;

fn sqlite(path: &Path, sql: &str) {
    let script = "import sqlite3, sys; sqlite3.connect(sys.argv[1]).executescript(sys.argv[2])";
    let status = Command::new("python3")
        .args(["-c", script])
        .arg(path)
        .arg(sql)
        .status()
        .unwrap();
    assert!(status.success());
}

fn post(path: &str, body: Value) -> Request<body::Body> {
    Request::post(path)
        .header("content-type", "application/json")
        .body(body::Body::from(body.to_string()))
        .unwrap()
}

// The file uses a rollback journal, so a writer's exclusive lock makes every read wait.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_canceled_traversal_releases_its_connection() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("locked.db");
    sqlite(
        &path,
        "CREATE TABLE parent (id INTEGER PRIMARY KEY); INSERT INTO parent VALUES (1);
         CREATE TABLE a (p INTEGER REFERENCES parent(id)); CREATE TABLE b (p INTEGER REFERENCES parent(id));
         CREATE TABLE c (p INTEGER REFERENCES parent(id)); CREATE TABLE d (p INTEGER REFERENCES parent(id));",
    );
    let state = Arc::new(State::default());
    let app = routes(state.clone());
    let url = format!("sqlite://{}", path.display());
    let added = app
        .clone()
        .oneshot(post("/api/connections", serde_json::json!({ "url": url })))
        .await
        .unwrap();
    assert_eq!(added.status(), StatusCode::CREATED);
    let connection = Arc::downgrade(&state.connection("c1").unwrap());

    let lock = "import sqlite3, sys; c = sqlite3.connect(sys.argv[1], isolation_level=None); \
        c.execute('BEGIN EXCLUSIVE'); print('locked', flush=True); sys.stdin.read()";
    let mut writer = Command::new("python3")
        .args(["-c", lock])
        .arg(&path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(writer.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    assert_eq!(line.trim(), "locked");

    let request = post(
        "/api/neighbors",
        serde_json::json!({ "entity": "c1:main.parent", "key": { "id": 1 } }),
    );
    let traversal = tokio::spawn(app.clone().oneshot(request));
    // The handler holds the connection from the moment it resolves the entity.
    while connection.strong_count() < 2 {
        tokio::task::yield_now().await;
    }
    traversal.abort();
    assert!(traversal.await.unwrap_err().is_cancelled());
    let removed = app
        .oneshot(
            Request::delete("/api/connections/c1")
                .body(body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(removed.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        connection.strong_count(),
        0,
        "a canceled traversal still holds the removed connection"
    );
    writer.kill().unwrap();
    writer.wait().unwrap();
}

#[tokio::test]
async fn an_older_refresh_never_replaces_a_newer_schema() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("refresh.db");
    sqlite(&path, "CREATE TABLE one (id INTEGER PRIMARY KEY);");
    let state = State::default();
    state
        .add(&format!("sqlite://{}", path.display()), None)
        .await
        .unwrap();
    let connection = state.connection("c1").unwrap();
    let before = connection.source.introspect().await.unwrap();
    sqlite(&path, "CREATE TABLE two (id INTEGER PRIMARY KEY);");
    let after = connection.source.introspect().await.unwrap();
    assert_eq!((before.len(), after.len()), (1, 2));

    // The older refresh has read the schema before the change and waits to publish it while the
    // newer refresh starts.
    let (release, released) = tokio::sync::oneshot::channel();
    let older = connection.refresh(async move |_: &Source| {
        released.await.unwrap();
        Ok(before)
    });
    let newer = async {
        tokio::task::yield_now().await;
        connection.refresh(async |_: &Source| Ok(after)).await
    };
    let finish_older = async {
        for _ in 0..10 {
            tokio::task::yield_now().await;
        }
        release.send(()).unwrap();
    };
    let (older, newer, ()) = tokio::join!(older, newer, finish_older);
    older.unwrap();
    newer.unwrap();
    assert_eq!(connection.schema().entities.len(), 2);
}
