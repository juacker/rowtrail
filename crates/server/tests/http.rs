//! The HTTP API and request checks, exercised through the complete router on real SQLite files.
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Method, Request, StatusCode, header},
};
use rowtrail_server::{Config, State, Token, app};
use serde_json::{Value, json};
use std::{path::Path, process::Command, sync::Arc};
use tempfile::tempdir;
use tower::ServiceExt;

const PORT: u16 = 4242;
const TOKEN: &str = "test-token";

fn server() -> Router {
    server_with(false)
}

fn server_with(dev_cors: bool) -> Router {
    let config = Config {
        port: PORT,
        token: Token::fixed(TOKEN.into()).unwrap(),
        dev_cors,
    };
    app(config, Arc::new(State::default()))
}

fn python(script: &str, path: &Path) {
    let status = Command::new("python3")
        .args(["-c", script])
        .arg(path)
        .status()
        .unwrap();
    assert!(status.success());
}

fn request(method: Method, path: &str, body: Option<Value>) -> Request<Body> {
    let builder = Request::builder()
        .method(method)
        .uri(path)
        .header(header::HOST, format!("127.0.0.1:{PORT}"))
        .header(header::AUTHORIZATION, format!("Bearer {TOKEN}"));
    match body {
        Some(body) => builder
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string())),
        None => builder.body(Body::empty()),
    }
    .unwrap()
}

async fn send(app: &Router, request: Request<Body>) -> (StatusCode, Value) {
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

async fn post(app: &Router, path: &str, body: Value) -> (StatusCode, Value) {
    send(app, request(Method::POST, path, Some(body))).await
}

async fn get(app: &Router, path: &str) -> (StatusCode, Value) {
    send(app, request(Method::GET, path, None)).await
}

fn sqlite_url(path: &Path) -> String {
    format!("sqlite://{}", path.display())
}

#[tokio::test]
async fn picker_checks_access_and_rejects_browser_supplied_paths() {
    let app = server();
    let path = "/api/connections/pick-sqlite";
    for (header, value, expected) in [
        (header::HOST, "remote.example", StatusCode::FORBIDDEN),
        (
            header::ORIGIN,
            "https://remote.example",
            StatusCode::FORBIDDEN,
        ),
        (header::AUTHORIZATION, "", StatusCode::UNAUTHORIZED),
    ] {
        let mut req = request(Method::POST, path, Some(json!({})));
        req.headers_mut().insert(header, value.parse().unwrap());
        assert_eq!(send(&app, req).await.0, expected);
    }
    let (status, error) = post(&app, path, json!({"url": "/private/db"})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(!error.to_string().contains("/private/db"));
}

#[tokio::test]
async fn host_origin_and_token_checks() {
    let app = server();
    let health = |host: &str| {
        Request::get("/api/health")
            .header(header::HOST, host)
            .body(Body::empty())
            .unwrap()
    };
    assert_eq!(send(&app, health("127.0.0.1:4242")).await.0, StatusCode::OK);
    assert_eq!(send(&app, health("localhost:4242")).await.0, StatusCode::OK);
    for host in [
        "evil.example:4242",
        "127.0.0.1:4243",
        "127.0.0.1",
        "localhost.evil:4242",
    ] {
        let (status, body) = send(&app, health(host)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{host}");
        assert_eq!(body["error"]["code"], "forbidden");
    }
    let no_host = Request::get("/").body(Body::empty()).unwrap();
    assert_eq!(send(&app, no_host).await.0, StatusCode::FORBIDDEN);

    for origin in ["http://127.0.0.1:4242", "http://localhost:4242"] {
        let mut req = request(Method::GET, "/api/connections", None);
        req.headers_mut()
            .insert(header::ORIGIN, origin.parse().unwrap());
        assert_eq!(send(&app, req).await.0, StatusCode::OK, "{origin}");
    }
    for origin in [
        "http://evil.example",
        "https://127.0.0.1:4242",
        "null",
        "http://localhost:5173",
    ] {
        let mut req = request(Method::GET, "/api/connections", None);
        req.headers_mut()
            .insert(header::ORIGIN, origin.parse().unwrap());
        assert_eq!(send(&app, req).await.0, StatusCode::FORBIDDEN, "{origin}");
    }

    for path in ["/api/connections", "/api/schema", "/api/unknown", "/api"] {
        let mut req = request(Method::GET, path, None);
        req.headers_mut().remove(header::AUTHORIZATION);
        let (status, body) = send(&app, req).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{path}");
        assert_eq!(body["error"]["code"], "unauthorized");
        for wrong in [
            "Bearer test-tokeN",
            "Bearer test-token2",
            "bearer test-token",
            "test-token",
        ] {
            let mut req = request(Method::GET, path, None);
            req.headers_mut()
                .insert(header::AUTHORIZATION, wrong.parse().unwrap());
            assert_eq!(send(&app, req).await.0, StatusCode::UNAUTHORIZED, "{wrong}");
        }
    }
    let (status, body) = get(&app, "/api/unknown").await;
    assert_eq!(
        (status, &body["error"]["code"]),
        (StatusCode::NOT_FOUND, &json!("not_found"))
    );
}

#[tokio::test]
async fn dev_cors_admits_only_the_vite_origin() {
    let app = server_with(true);
    let preflight = Request::builder()
        .method(Method::OPTIONS)
        .uri("/api/search")
        .header(header::HOST, "127.0.0.1:4242")
        .header(header::ORIGIN, "http://localhost:5173")
        .body(Body::empty())
        .unwrap();
    let response = app.clone().oneshot(preflight).await.unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
        "http://localhost:5173"
    );
    let mut req = request(Method::GET, "/api/connections", None);
    req.headers_mut()
        .insert(header::ORIGIN, "http://127.0.0.1:5173".parse().unwrap());
    let response = app.clone().oneshot(req).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
        "http://127.0.0.1:5173"
    );
    let mut req = request(Method::GET, "/api/connections", None);
    req.headers_mut()
        .insert(header::ORIGIN, "http://localhost:5174".parse().unwrap());
    assert_eq!(send(&app, req).await.0, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn sample_file_search_reopen_and_follow_relations() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("sample.db");
    let generator = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../dev/make_sample.py");
    assert!(
        Command::new("python3")
            .arg(generator)
            .args(["--scale", "0.1", "--out"])
            .arg(&path)
            .status()
            .unwrap()
            .success()
    );
    let before = std::fs::read(&path).unwrap();
    let app = server();

    let (status, info) = post(&app, "/api/connections", json!({"url": sqlite_url(&path)})).await;
    assert_eq!(status, StatusCode::CREATED, "{info}");
    assert_eq!(info["id"], "c1");
    assert_eq!(info["name"], "sample.db");
    assert_eq!(info["database"], "sample.db");
    assert_eq!(info["engine"], "sqlite");
    assert_eq!(info["readonly"]["session_enforced"], true);
    assert!(!info.to_string().contains(dir.path().to_str().unwrap()));
    let (_, list) = get(&app, "/api/connections").await;
    assert_eq!(list, json!([info]));
    let (_, schema) = get(&app, "/api/schema").await;
    assert_eq!(
        schema["entities"].as_array().unwrap().len() as u64,
        info["entity_count"].as_u64().unwrap()
    );

    let (status, found) = post(&app, "/api/search", json!({"q": "Smith", "limit": 1})).await;
    assert_eq!(status, StatusCode::OK, "{found}");
    assert_eq!(found["query_kind"], "text");
    assert_eq!(found["truncated"], true);
    let hit = &found["hits"][0]["row"];
    assert_eq!(hit["entity"], "c1:main.users");

    let (status, reopened) = post(
        &app,
        "/api/row",
        json!({"entity": hit["entity"], "key": hit["key"]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(&reopened, hit);

    let (status, neighbors) = post(
        &app,
        "/api/neighbors",
        json!({"entity": hit["entity"], "key": hit["key"]}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let orders = neighbors["groups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["relation"] == "c1:fk:orders.user_id->users.id")
        .unwrap();
    assert_eq!(orders["direction"], "incoming");
    let count = orders["count"].as_i64().unwrap();
    assert!(count > 1);

    let page = |offset: i64| {
        json!({"entity": hit["entity"], "key": hit["key"], "relation": orders["relation"],
               "direction": "incoming", "limit": 1, "offset": offset})
    };
    let mut seen = Vec::new();
    for offset in 0..count {
        let (status, related) = post(&app, "/api/related", page(offset)).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(related["total"], count);
        let order = &related["rows"][0];
        assert_eq!(order["row"]["user_id"], hit["key"]["id"]);
        seen.push(order["key"].clone());
        // Following the order back reaches the same user.
        let (_, owner) = post(
            &app,
            "/api/related",
            json!({"entity": "c1:main.orders", "key": order["key"],
                   "relation": orders["relation"], "direction": "outgoing"}),
        )
        .await;
        assert_eq!(owner["rows"], json!([hit]));
    }
    seen.sort_by_key(|k| k["id"].as_i64());
    seen.dedup();
    assert_eq!(seen.len() as i64, count);

    let (status, error) = post(
        &app,
        "/api/related",
        page(0)
            .as_object()
            .cloned()
            .map(|mut p| {
                p.insert("direction".into(), json!("outgoing"));
                Value::Object(p)
            })
            .unwrap(),
    )
    .await;
    assert_eq!(
        (status, &error["error"]["code"]),
        (StatusCode::NOT_FOUND, &json!("not_found"))
    );
    let (status, error) = post(
        &app,
        "/api/row",
        json!({"entity": "c1:main.users", "key": {"id": -1}}),
    )
    .await;
    assert_eq!(
        (status, &error["error"]["code"]),
        (StatusCode::NOT_FOUND, &json!("not_found"))
    );
    let (status, error) = post(
        &app,
        "/api/row",
        json!({"entity": "c1:main.users", "key": {"nope": 1}}),
    )
    .await;
    assert_eq!(
        (status, &error["error"]["code"]),
        (StatusCode::BAD_REQUEST, &json!("invalid_key"))
    );
    let (status, error) = post(&app, "/api/search", json!({"q": " "})).await;
    assert_eq!(
        (status, &error["error"]["code"]),
        (StatusCode::BAD_REQUEST, &json!("bad_request"))
    );

    let (status, refreshed) = post(&app, "/api/connections/c1/refresh", json!({})).await;
    assert_eq!((status, &refreshed), (StatusCode::OK, &info));
    let (status, _) = send(&app, request(Method::DELETE, "/api/connections/c1", None)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = send(&app, request(Method::DELETE, "/api/connections/c1", None)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = post(
        &app,
        "/api/row",
        json!({"entity": hit["entity"], "key": hit["key"]}),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(std::fs::read(&path).unwrap(), before);
}

#[tokio::test]
async fn unavailable_navigation_and_connection_errors() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("mismatch.db");
    python(
        "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.executescript(\"\
         CREATE TABLE parent (id INTEGER PRIMARY KEY);\
         CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id TEXT REFERENCES parent(id));\
         INSERT INTO parent VALUES (1); INSERT INTO child VALUES (1, '1');\"); c.commit()",
        &path,
    );
    let app = server();
    let (status, info) = post(
        &app,
        "/api/connections",
        json!({"name": "Mine", "url": sqlite_url(&path)}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(info["name"], "Mine");
    let (_, schema) = get(&app, "/api/schema").await;
    let relation = &schema["relations"][0];
    assert_eq!(relation["navigable"], false);
    let (status, error) = post(
        &app,
        "/api/related",
        json!({"entity": "c1:main.child", "key": {"id": 1}, "relation": relation["id"], "direction": "outgoing"}),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(error["error"]["code"], "navigation_unavailable");

    let secret = "postgres://reader:hunter2@db.example/app";
    let (status, error) = post(&app, "/api/connections", json!({"url": secret})).await;
    assert_eq!(
        (status, &error["error"]["code"]),
        (StatusCode::BAD_REQUEST, &json!("unsupported_url"))
    );
    assert!(!error.to_string().contains("hunter2"));
    let (status, error) = post(&app, "/api/connections", json!({"url": "ftp://x/y"})).await;
    assert_eq!(
        (status, &error["error"]["code"]),
        (StatusCode::BAD_REQUEST, &json!("unsupported_url"))
    );
    let missing = sqlite_url(&dir.path().join("missing.db"));
    let (status, error) = post(&app, "/api/connections", json!({"url": missing})).await;
    assert_eq!(
        (status, &error["error"]["code"]),
        (StatusCode::BAD_GATEWAY, &json!("connect_failed"))
    );
    assert!(!dir.path().join("missing.db").exists());
    let (status, error) = post(&app, "/api/connections", json!({"name": "x"})).await;
    assert_eq!(
        (status, &error["error"]["code"]),
        (StatusCode::BAD_REQUEST, &json!("bad_request"))
    );
    let (_, list) = get(&app, "/api/connections").await;
    assert_eq!(list.as_array().unwrap().len(), 1);
}

/// A WAL database whose side files are missing in a folder the user cannot write.
#[cfg(unix)]
#[tokio::test]
async fn unopenable_wal_database_reports_cannot_open_readonly() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempdir().unwrap();
    let folder = dir.path().join("ro");
    std::fs::create_dir(&folder).unwrap();
    let path = folder.join("wal.db");
    python(
        "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute('PRAGMA journal_mode=WAL');\
         c.execute('CREATE TABLE t (id INTEGER PRIMARY KEY)'); c.commit(); c.close()",
        &path,
    );
    assert!(!folder.join("wal.db-wal").exists());
    std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o555)).unwrap();
    let writable = std::fs::write(folder.join("probe"), b"").is_ok();
    let app = server();
    let (status, error) = post(&app, "/api/connections", json!({"url": sqlite_url(&path)})).await;
    std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o755)).unwrap();
    if writable {
        return; // Permissions are not enforced for this user (root).
    }
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(error["error"]["code"], "cannot_open_readonly");
    assert!(
        error["error"]["message"]
            .as_str()
            .unwrap()
            .contains("-wal and -shm")
    );
    let (_, list) = get(&app, "/api/connections").await;
    assert_eq!(list, json!([]));
}

#[tokio::test]
async fn ui_routes_serve_index_and_reject_missing_assets() {
    let app = server();
    let page = |path: &str| {
        Request::get(path)
            .header(header::HOST, "localhost:4242")
            .body(Body::empty())
            .unwrap()
    };
    for path in ["/", "/index.html", "/some/client/route"] {
        let response = app.clone().oneshot(page(path)).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        assert_eq!(
            response.headers()[header::CONTENT_TYPE],
            "text/html; charset=utf-8"
        );
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        assert!(body.starts_with(b"<!doctype html>"), "{path}");
    }
    let response = app
        .clone()
        .oneshot(page("/assets/missing.js"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
}
