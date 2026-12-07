use rowtrail_core::{
    explore::{Direction, ExploreError, Page, neighbors, related, row},
    infer::infer_schema,
    schema::{RawColumn, RawForeignKey, RawTable, RelationKind, Schema},
    search::search,
    source::{Source, SourceError},
};
use serde_json::{Map, Value as Json, json};
use sqlx::{ConnectOptions, Connection, SqliteConnection, sqlite::SqliteConnectOptions};
use std::{path::Path, process::Command, time::Duration};
use tempfile::tempdir;

async fn open(path: &Path) -> (Source, Schema) {
    let source = Source::connect(&format!("sqlite://{}", path.display()).parse().unwrap())
        .await
        .unwrap();
    let schema = infer_schema("c1", &source.introspect().await.unwrap());
    (source, schema)
}
async fn writer(path: &Path) -> SqliteConnection {
    SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(true)
        .connect()
        .await
        .unwrap()
}
async fn execute(path: &Path, sql: &str) {
    let mut conn = writer(path).await;
    sqlx::raw_sql(sqlx::AssertSqlSafe(sql.to_owned()))
        .execute(&mut conn)
        .await
        .unwrap();
    conn.close().await.unwrap();
}
fn key(value: Json) -> Map<String, Json> {
    value.as_object().unwrap().clone()
}
// What a browser sends back: it holds numbers as doubles and writes whole ones without a fraction.
fn browser(value: &Json) -> Json {
    match value {
        Json::Number(n) => {
            let x = n.as_f64().unwrap();
            serde_json::from_str(&if x == 0.0 { "0".into() } else { x.to_string() }).unwrap()
        }
        Json::Object(o) => Json::Object(o.iter().map(|(k, v)| (k.clone(), browser(v))).collect()),
        other => other.clone(),
    }
}
fn relation<'a>(schema: &'a Schema, from: &str, column: &str) -> &'a str {
    &schema
        .relations
        .iter()
        .find(|r| r.from.entity == format!("c1:main.{from}") && r.from.columns == [column])
        .unwrap_or_else(|| panic!("no relation from {from}.{column}"))
        .id
}

#[tokio::test]
async fn sample_database_rows_neighbors_and_related() {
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
    let mut direct = writer(&path).await;
    let (user, account, email): (i64, i64, String) = sqlx::query_as(
        "SELECT id, account_id, email FROM users WHERE id =
           (SELECT user_id FROM orders GROUP BY user_id ORDER BY COUNT(*) DESC, user_id LIMIT 1)",
    )
    .fetch_one(&mut direct)
    .await
    .unwrap();
    let (source, schema) = open(&path).await;

    let found = row(&source, &schema, "c1:main.users", &key(json!({"id": user})))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(found.key, Some(key(json!({"id": user}))));
    assert_eq!(found.row["email"], email.as_str());
    assert_eq!(found.label, email);
    // Only the key the row is emitted with opens it.
    for other in [
        json!({"email": email}),
        json!({"id": user.to_string()}),
        json!({"id": -1}),
    ] {
        assert!(
            row(&source, &schema, "c1:main.users", &key(other.clone()))
                .await
                .unwrap()
                .is_none(),
            "{other}"
        );
    }

    // Every group count matches an independent COUNT(*) over the same columns.
    let groups = neighbors(&source, &schema, "c1:main.users", &key(json!({"id": user})))
        .await
        .unwrap()
        .unwrap()
        .groups;
    let seen: Vec<_> = groups
        .iter()
        .map(|g| (g.target_entity.as_str(), g.direction))
        .collect();
    assert!(seen.contains(&("c1:main.accounts", Direction::Outgoing)));
    assert!(seen.contains(&("c1:main.orders", Direction::Incoming)));
    assert!(seen.contains(&("c1:main.support_tickets", Direction::Incoming)));
    for g in &groups {
        let r = schema
            .relations
            .iter()
            .find(|r| r.id == g.relation)
            .unwrap();
        let (here, there) = match g.direction {
            Direction::Outgoing => (&r.from, &r.to),
            Direction::Incoming => (&r.to, &r.from),
        };
        let table = there.entity.trim_start_matches("c1:main.");
        let sql = format!(
            "SELECT COUNT(*) FROM \"{table}\" WHERE \"{}\" = (SELECT \"{}\" FROM users WHERE id = ?)",
            there.columns[0], here.columns[0]
        );
        let expected: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
            .bind(user)
            .fetch_one(&mut direct)
            .await
            .unwrap();
        assert_eq!(g.count, expected, "{}", g.relation);
    }

    let accounts = related(
        &source,
        &schema,
        "c1:main.users",
        &key(json!({"id": user})),
        relation(&schema, "users", "account_id"),
        Direction::Outgoing,
        Page::default(),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(accounts.total, 1);
    assert_eq!(accounts.rows.len(), 1);
    assert_eq!(accounts.rows[0].key, Some(key(json!({"id": account}))));

    // Pages through an incoming relation in key order without gaps or overlap.
    let orders = relation(&schema, "orders", "user_id");
    let expected: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM orders WHERE user_id = ? ORDER BY id")
            .bind(user)
            .fetch_all(&mut direct)
            .await
            .unwrap();
    assert!(expected.len() > 2, "fixture needs several orders");
    let mut ids = Vec::new();
    for offset in (0..expected.len() as u32 + 2).step_by(2) {
        let page = related(
            &source,
            &schema,
            "c1:main.users",
            &key(json!({"id": user})),
            orders,
            Direction::Incoming,
            Page {
                limit: Some(2),
                offset,
            },
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(page.total, expected.len() as i64);
        ids.extend(page.rows.iter().map(|r| r.row["id"].as_i64().unwrap()));
    }
    assert_eq!(ids, expected);

    // An order reaches keyless history rows through an inferred relation and a composite-key child.
    let order = expected[0];
    let history = schema
        .relations
        .iter()
        .find(|r| r.from.entity == "c1:main.order_status_history")
        .unwrap();
    assert_eq!(history.kind, RelationKind::Inferred);
    let rows = related(
        &source,
        &schema,
        "c1:main.orders",
        &key(json!({"id": order})),
        &history.id,
        Direction::Incoming,
        Page::default(),
    )
    .await
    .unwrap()
    .unwrap();
    let expected: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM order_status_history WHERE order_id = ?")
            .bind(order)
            .fetch_one(&mut direct)
            .await
            .unwrap();
    assert!(expected > 0);
    assert_eq!(rows.total, expected);
    assert_eq!(rows.rows.len() as i64, expected);
    assert!(rows.rows.iter().all(|r| r.key.is_none()));
    let line: (i64, i64) =
        sqlx::query_as("SELECT order_id, line_no FROM order_items ORDER BY order_id, line_no")
            .fetch_one(&mut direct)
            .await
            .unwrap();
    let item = row(
        &source,
        &schema,
        "c1:main.order_items",
        &key(json!({"line_no": line.1, "order_id": line.0})),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        item.key,
        Some(key(json!({"order_id": line.0, "line_no": line.1})))
    );

    // A self-referencing relation appears in both directions.
    let (child, parent): (i64, i64) = sqlx::query_as(
        "SELECT id, parent_id FROM categories WHERE parent_id IS NOT NULL ORDER BY id",
    )
    .fetch_one(&mut direct)
    .await
    .unwrap();
    let parent_rel = relation(&schema, "categories", "parent_id");
    for (id, direction, expected) in [
        (child, Direction::Outgoing, parent),
        (parent, Direction::Incoming, child),
    ] {
        let page = related(
            &source,
            &schema,
            "c1:main.categories",
            &key(json!({"id": id})),
            parent_rel,
            direction,
            Page {
                limit: Some(1000),
                offset: 0,
            },
        )
        .await
        .unwrap()
        .unwrap();
        assert!(page.rows.iter().any(|r| r.row["id"] == expected));
    }
    direct.close().await.unwrap();
}

#[tokio::test]
async fn keys_round_trip_their_serialized_form() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("keys.db");
    execute(
        &path,
        "CREATE TABLE blobs (b BLOB PRIMARY KEY, n TEXT);
         INSERT INTO blobs VALUES (x'0102', 'two bytes');
         CREATE TABLE big (id INT NOT NULL PRIMARY KEY, n TEXT);
         INSERT INTO big VALUES (9007199254740993, 'big');
         CREATE TABLE strict_big (id INT NOT NULL PRIMARY KEY, n TEXT) STRICT;
         INSERT INTO strict_big VALUES (9007199254740993, 'strict');
         CREATE TABLE reals (x REAL PRIMARY KEY, n TEXT);
         INSERT INTO reals VALUES (2.5, 'real'), (3, 'whole');
         CREATE TABLE fallback (code TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE);
         INSERT INTO fallback VALUES (NULL, 'a@example.com'), ('x', 'b@example.com');
         CREATE TABLE any_key (id ANY PRIMARY KEY, n TEXT) STRICT;
         INSERT INTO any_key VALUES (9.007199254740993e18, 'real'), (9007199254740993000, 'integer'),
           (3.0, 'whole real'), (-0.0, 'zero');
         CREATE TABLE unique_index (code TEXT NOT NULL COLLATE NOCASE, n TEXT);
         CREATE UNIQUE INDEX binary_code ON unique_index(code COLLATE BINARY);
         INSERT INTO unique_index VALUES ('a', 'lower'), ('A', 'upper');
         CREATE TABLE binary_pk (code TEXT COLLATE NOCASE NOT NULL, n TEXT,
           PRIMARY KEY (code COLLATE BINARY)) WITHOUT ROWID;
         INSERT INTO binary_pk VALUES ('a', 'lower'), ('A', 'upper');
         CREATE TABLE adjacent (x REAL PRIMARY KEY, n TEXT);",
    )
    .await;
    // Adjacent doubles, inserted bit-exact.
    let mut conn = writer(&path).await;
    let adjacent = [
        (0x3fed18f6ead1b446_u64, "upper"),
        (0x3fed18f6ead1b445, "lower"),
    ];
    for (bits, n) in adjacent {
        sqlx::query("INSERT INTO adjacent VALUES (?, ?)")
            .bind(f64::from_bits(bits))
            .bind(n)
            .execute(&mut conn)
            .await
            .unwrap();
    }
    conn.close().await.unwrap();
    let (source, schema) = open(&path).await;
    for (entity, stored) in [
        ("blobs", json!({"b": {"$bytes": "AQI=", "len": 2}})),
        ("big", json!({"id": "9007199254740993"})),
        ("strict_big", json!({"id": "9007199254740993"})),
        ("reals", json!({"x": 2.5})),
        ("reals", json!({"x": 3.0})),
        ("fallback", json!({"email": "a@example.com"})),
        ("fallback", json!({"code": "x"})),
        ("any_key", json!({"id": 9.007199254740993e18})),
        ("any_key", json!({"id": 3.0})),
        ("any_key", json!({"id": -0.0})),
        ("unique_index", json!({"code": "a"})),
        ("unique_index", json!({"code": "A"})),
        ("binary_pk", json!({"code": "a"})),
        ("binary_pk", json!({"code": "A"})),
    ] {
        let id = format!("c1:main.{entity}");
        for sent in [stored.clone(), browser(&stored)] {
            let found = row(&source, &schema, &id, &key(sent.clone()))
                .await
                .unwrap()
                .unwrap_or_else(|| panic!("{entity} {sent}"));
            assert_eq!(found.key, Some(key(stored.clone())), "{entity} {sent}");
        }
    }
    // The browser writes this REAL key as an integer, which must not open the INTEGER row.
    assert_eq!(
        browser(&json!({"id": 9.007199254740993e18})),
        json!({"id": 9007199254740993000u64})
    );
    let integer = row(
        &source,
        &schema,
        "c1:main.any_key",
        &key(json!({"id": 9007199254740993000u64})),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(integer.row["n"], "real");
    // A whole number beyond 2^53 in an ANY column has no key, so a string cannot open it either.
    assert!(
        row(
            &source,
            &schema,
            "c1:main.any_key",
            &key(json!({"id": "9007199254740993000"}))
        )
        .await
        .unwrap()
        .is_none()
    );
    // A parser that does not round correctly reads the first double as the second.
    for (bits, n) in adjacent {
        let stored = row(
            &source,
            &schema,
            "c1:main.adjacent",
            &key(json!({"x": f64::from_bits(bits)})),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(stored.row["n"], n);
        let wire = serde_json::to_string(&stored).unwrap();
        let sent: Json = serde_json::from_str(&wire).unwrap();
        let sent = browser(&sent["key"]);
        let sent: Json = serde_json::from_str(&sent.to_string()).unwrap();
        let found = row(&source, &schema, "c1:main.adjacent", &key(sent))
            .await
            .unwrap()
            .unwrap_or_else(|| panic!("{wire}"));
        assert_eq!(found.row["n"], n, "{wire}");
    }
    // Keys that differ only in case open different rows, though the column ignores case.
    for (entity, code, n) in [("unique_index", "A", "upper"), ("binary_pk", "a", "lower")] {
        let found = row(
            &source,
            &schema,
            &format!("c1:main.{entity}"),
            &key(json!({"code": code})),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(found.row["n"], n, "{entity}");
    }
    for bad in [
        json!({}),
        json!({"id": 1, "n": "big"}),
        json!({"n": "big"}),
        json!({"id": null}),
        json!({"id": true}),
        json!({"id": [1]}),
        json!({"id": {"$bytes": "AQI=", "len": 3}}),
        json!({"id": {"$bytes": "AQI=", "len": 2, "extra": 1}}),
        json!({"id": {"$bytes": "not base64", "len": 2}}),
    ] {
        assert_eq!(
            row(&source, &schema, "c1:main.big", &key(bad.clone()))
                .await
                .err(),
            Some(ExploreError::InvalidKey),
            "{bad}"
        );
    }
    let long = format!("{{\"$bytes\": \"{}\", \"len\": 65}}", "A".repeat(88));
    assert_eq!(
        row(
            &source,
            &schema,
            "c1:main.blobs",
            &key(json!({"b": serde_json::from_str::<Json>(&long).unwrap()}))
        )
        .await
        .err(),
        Some(ExploreError::InvalidKey)
    );
    assert_eq!(
        row(&source, &schema, "c1:main.absent", &key(json!({"id": 1})))
            .await
            .err(),
        Some(ExploreError::UnknownEntity)
    );
}

#[tokio::test]
async fn related_rows_validate_requests_and_handle_null_references() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("related.db");
    execute(
        &path,
        "CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT);
         INSERT INTO parent VALUES (1, 'one'), (2, 'two');
         CREATE TABLE child (parent_id INTEGER REFERENCES parent(id), n INTEGER);
         WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < 1001)
         INSERT INTO child SELECT 1, 1002 - i FROM seq;
         INSERT INTO child VALUES (NULL, 0);",
    )
    .await;
    let (source, schema) = open(&path).await;
    let rel = relation(&schema, "child", "parent_id").to_owned();
    let one = key(json!({"id": 1}));
    let page = |limit, offset| Page { limit, offset };
    let all = related(
        &source,
        &schema,
        "c1:main.parent",
        &one,
        &rel,
        Direction::Incoming,
        page(Some(u32::MAX), 0),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(all.total, 1001);
    assert_eq!(all.rows.len(), 1000);
    // Keyless targets are ordered by all columns.
    let n: Vec<_> = all
        .rows
        .iter()
        .map(|r| r.row["n"].as_i64().unwrap())
        .collect();
    assert_eq!(n, (1..=1000).collect::<Vec<_>>());
    let default = related(
        &source,
        &schema,
        "c1:main.parent",
        &one,
        &rel,
        Direction::Incoming,
        page(None, 1000),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(default.rows.len(), 1);
    assert_eq!(default.rows[0].row["n"], 1001);
    let first = related(
        &source,
        &schema,
        "c1:main.parent",
        &one,
        &rel,
        Direction::Incoming,
        page(None, 0),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(first.rows.len(), 25);
    assert_eq!(
        related(
            &source,
            &schema,
            "c1:main.parent",
            &one,
            &rel,
            Direction::Incoming,
            page(Some(0), 0)
        )
        .await
        .err(),
        Some(ExploreError::InvalidLimit)
    );
    for (entity, direction) in [
        ("c1:main.parent", Direction::Outgoing),
        ("c1:main.child", Direction::Incoming),
    ] {
        assert_eq!(
            related(
                &source,
                &schema,
                entity,
                &one,
                &rel,
                direction,
                page(None, 0)
            )
            .await
            .err(),
            Some(ExploreError::UnknownRelation)
        );
    }
    assert_eq!(
        related(
            &source,
            &schema,
            "c1:main.parent",
            &one,
            "c1:fk:nope",
            Direction::Incoming,
            page(None, 0)
        )
        .await
        .err(),
        Some(ExploreError::UnknownRelation)
    );
    let missing = key(json!({"id": 9}));
    assert!(
        related(
            &source,
            &schema,
            "c1:main.parent",
            &missing,
            &rel,
            Direction::Incoming,
            page(None, 0)
        )
        .await
        .unwrap()
        .is_none()
    );
    assert!(
        neighbors(&source, &schema, "c1:main.parent", &missing)
            .await
            .unwrap()
            .is_none()
    );
    let two = neighbors(&source, &schema, "c1:main.parent", &key(json!({"id": 2})))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(two.groups.len(), 1);
    assert_eq!(two.groups[0].count, 0);
    assert_eq!(
        serde_json::to_value(&two).unwrap(),
        json!({"groups": [{"relation": rel, "direction": "incoming", "target_entity": "c1:main.child", "count": 0}]})
    );
}

#[tokio::test]
async fn null_references_match_nothing() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("null.db");
    execute(
        &path,
        "CREATE TABLE parent (id INTEGER PRIMARY KEY, code TEXT UNIQUE);
         INSERT INTO parent VALUES (1, NULL);
         CREATE TABLE child (id INTEGER PRIMARY KEY, parent_code TEXT REFERENCES parent(code));
         INSERT INTO child VALUES (1, NULL);",
    )
    .await;
    let (source, schema) = open(&path).await;
    let rel = relation(&schema, "child", "parent_code");
    let one = key(json!({"id": 1}));
    for (entity, direction) in [
        ("c1:main.child", Direction::Outgoing),
        ("c1:main.parent", Direction::Incoming),
    ] {
        let groups = neighbors(&source, &schema, entity, &one)
            .await
            .unwrap()
            .unwrap()
            .groups;
        assert_eq!(groups.len(), 1);
        assert_eq!((groups[0].direction, groups[0].count), (direction, 0));
        let page = related(
            &source,
            &schema,
            entity,
            &one,
            rel,
            direction,
            Page::default(),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(page.rows.is_empty());
        assert_eq!(page.total, 0);
    }
}

// Counts and pages in both directions of `relation`, keyed by `id` on both sides.
async fn both_ways(
    source: &Source,
    schema: &Schema,
    rel: &str,
    (from, from_id): (&str, i64),
    (to, to_id): (&str, i64),
) -> [(i64, usize); 2] {
    let mut out = [(0, 0); 2];
    for (i, (entity, id, direction)) in [
        (from, from_id, Direction::Outgoing),
        (to, to_id, Direction::Incoming),
    ]
    .into_iter()
    .enumerate()
    {
        let entity = format!("c1:main.{entity}");
        let one = key(json!({"id": id}));
        let groups = neighbors(source, schema, &entity, &one)
            .await
            .unwrap()
            .unwrap()
            .groups;
        let group = groups
            .iter()
            .find(|g| g.relation == rel && g.direction == direction)
            .unwrap();
        let page = related(
            source,
            schema,
            &entity,
            &one,
            rel,
            direction,
            Page::default(),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(page.total, group.count, "{entity} {direction:?}");
        out[i] = (group.count, page.rows.len());
    }
    out
}

async fn assert_unavailable(source: &Source, schema: &Schema, rel: &str) {
    let r = schema.relations.iter().find(|r| r.id == rel).unwrap();
    assert!(!r.navigable);
    for (end, direction) in [(&r.from, Direction::Outgoing), (&r.to, Direction::Incoming)] {
        let one = key(json!({"id": 1}));
        let groups = neighbors(source, schema, &end.entity, &one)
            .await
            .unwrap()
            .unwrap()
            .groups;
        assert!(groups.iter().all(|g| g.relation != rel));
        assert_eq!(
            related(
                source,
                schema,
                &end.entity,
                &one,
                rel,
                direction,
                Page::default()
            )
            .await
            .unwrap_err(),
            ExploreError::NavigationUnavailable
        );
    }
}

fn declared<'a>(schema: &'a Schema, from: &str, column: &str) -> &'a str {
    &schema
        .relations
        .iter()
        .find(|r| {
            r.kind == RelationKind::Fk
                && r.from.entity == format!("c1:main.{from}")
                && r.from.columns == [column]
        })
        .unwrap()
        .id
}

#[tokio::test]
async fn declared_relations_match_like_foreign_key_checks() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("fk.db");
    // Every child is accepted by SQLite's own foreign key check.
    execute(
        &path,
        "PRAGMA foreign_keys = ON;
         CREATE TABLE nocase_parent (id INTEGER PRIMARY KEY, code TEXT COLLATE NOCASE UNIQUE);
         INSERT INTO nocase_parent VALUES (1, 'AbC');
         CREATE TABLE plain_child (id INTEGER PRIMARY KEY, code TEXT REFERENCES nocase_parent(code));
         INSERT INTO plain_child VALUES (1, 'abc');
         CREATE TABLE int_parent (id INTEGER PRIMARY KEY);
         INSERT INTO int_parent VALUES (1);
         CREATE TABLE text_child (id INTEGER PRIMARY KEY, parent TEXT REFERENCES int_parent(id));
         INSERT INTO text_child VALUES (1, '001');
         CREATE TABLE binary_parent (id INTEGER PRIMARY KEY, code TEXT UNIQUE);
         INSERT INTO binary_parent VALUES (1, 'abc'), (2, 'AbC');
         CREATE TABLE nocase_child (id INTEGER PRIMARY KEY,
           code TEXT COLLATE NOCASE REFERENCES binary_parent(code));
         INSERT INTO nocase_child VALUES (1, 'abc');
         CREATE TABLE text_parent (id INTEGER PRIMARY KEY, code TEXT UNIQUE);
         INSERT INTO text_parent VALUES (1, '1');
         CREATE TABLE untyped_child (id INTEGER PRIMARY KEY, code REFERENCES text_parent(code));
         INSERT INTO untyped_child VALUES (1, 1);",
    )
    .await;
    let mut conn = writer(&path).await;
    let violations: Vec<(String,)> = sqlx::query_as("PRAGMA foreign_key_check")
        .fetch_all(&mut conn)
        .await
        .unwrap();
    assert!(violations.is_empty());
    conn.close().await.unwrap();
    let (source, schema) = open(&path).await;
    let rel = declared(&schema, "plain_child", "code");
    let found = both_ways(
        &source,
        &schema,
        rel,
        ("plain_child", 1),
        ("nocase_parent", 1),
    )
    .await;
    assert_eq!(found, [(1, 1), (1, 1)], "parent collation");
    let rel = declared(&schema, "text_child", "parent");
    assert_unavailable(&source, &schema, rel).await;
    let rel = declared(&schema, "nocase_child", "code");
    let found = both_ways(
        &source,
        &schema,
        rel,
        ("nocase_child", 1),
        ("binary_parent", 1),
    )
    .await;
    assert_eq!(found, [(1, 1), (1, 1)], "child collation ignored");
    let found = both_ways(
        &source,
        &schema,
        rel,
        ("nocase_child", 1),
        ("binary_parent", 2),
    )
    .await;
    assert_eq!(found[1], (0, 0), "distinct parent");
    assert_unavailable(&source, &schema, declared(&schema, "untyped_child", "code")).await;
}

#[tokio::test]
async fn affinity_mismatches_stay_in_the_schema_but_are_not_navigable() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("affinity.db");
    // The catalog reports "" for both an explicitly empty type (NUMERIC) and an omitted one
    // (BLOB). STRICT ANY keeps text as text; ordinary ANY converts '001' to an integer.
    execute(
        &path,
        "PRAGMA foreign_keys = ON;
         CREATE TABLE empty_parent (id INTEGER PRIMARY KEY, code \"\" UNIQUE);
         INSERT INTO empty_parent VALUES (1, '001');
         CREATE TABLE undeclared_child (id INTEGER PRIMARY KEY, code REFERENCES empty_parent(code));
         INSERT INTO undeclared_child VALUES (1, '001');
         CREATE TABLE strict_parent (id INTEGER PRIMARY KEY, code ANY UNIQUE) STRICT;
         INSERT INTO strict_parent VALUES (1, 1), (2, '001');
         CREATE TABLE ordinary_any (id INTEGER PRIMARY KEY, code ANY REFERENCES strict_parent(code));
         INSERT INTO ordinary_any VALUES (1, '001');
         CREATE TABLE strict_child (id INTEGER PRIMARY KEY,
           code ANY REFERENCES strict_parent(code)) STRICT;
         INSERT INTO strict_child VALUES (1, '001');
         CREATE TABLE owners (id INTEGER PRIMARY KEY);
         INSERT INTO owners VALUES (1);
         CREATE TABLE assets (id INTEGER PRIMARY KEY, owner_id SERIAL);
         INSERT INTO assets VALUES (1, 1);",
    )
    .await;
    let (source, schema) = open(&path).await;
    assert_unavailable(
        &source,
        &schema,
        declared(&schema, "undeclared_child", "code"),
    )
    .await;
    assert_unavailable(&source, &schema, declared(&schema, "ordinary_any", "code")).await;
    let inferred = relation(&schema, "assets", "owner_id");
    assert!(inferred.contains(":inferred:"), "{inferred}");
    assert_unavailable(&source, &schema, inferred).await;
    let rel = declared(&schema, "strict_child", "code");
    let found = both_ways(
        &source,
        &schema,
        rel,
        ("strict_child", 1),
        ("strict_parent", 2),
    )
    .await;
    assert_eq!(found, [(1, 1), (1, 1)], "STRICT ANY on both sides");
}

#[tokio::test]
async fn incoming_rows_join_the_exact_source_row() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("identity.db");
    execute(
        &path,
        "CREATE TABLE parent (code TEXT COLLATE NOCASE NOT NULL, num INTEGER UNIQUE,
           PRIMARY KEY (code COLLATE BINARY)) WITHOUT ROWID;
         INSERT INTO parent VALUES ('a', 1), ('A', 2);
         CREATE TABLE child (id INTEGER PRIMARY KEY, parent_num INTEGER REFERENCES parent(num));
         INSERT INTO child VALUES (1, 1), (2, 2), (3, 2);",
    )
    .await;
    let (source, schema) = open(&path).await;
    let rel = declared(&schema, "child", "parent_num");
    for (code, expected) in [("a", 1), ("A", 2)] {
        let groups = neighbors(
            &source,
            &schema,
            "c1:main.parent",
            &key(json!({"code": code})),
        )
        .await
        .unwrap()
        .unwrap()
        .groups;
        assert_eq!(groups[0].count, expected, "{code}");
        let page = related(
            &source,
            &schema,
            "c1:main.parent",
            &key(json!({"code": code})),
            rel,
            Direction::Incoming,
            Page::default(),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(page.rows.len() as i64, expected, "{code}");
    }
}

#[tokio::test]
async fn related_pages_break_collation_ties() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("ties.db");
    execute(
        &path,
        "CREATE TABLE parent (id INTEGER PRIMARY KEY);
         INSERT INTO parent VALUES (1);
         CREATE TABLE child (code TEXT COLLATE NOCASE NOT NULL,
           parent_id INTEGER REFERENCES parent(id), PRIMARY KEY (code COLLATE BINARY));
         INSERT INTO child VALUES ('b', 1), ('a', 1), ('B', 1), ('A', 1);",
    )
    .await;
    let (source, schema) = open(&path).await;
    let rel = relation(&schema, "child", "parent_id");
    let mut codes = Vec::new();
    for offset in 0..4 {
        let page = related(
            &source,
            &schema,
            "c1:main.parent",
            &key(json!({"id": 1})),
            rel,
            Direction::Incoming,
            Page {
                limit: Some(1),
                offset,
            },
        )
        .await
        .unwrap()
        .unwrap();
        codes.extend(page.rows.iter().map(|r| r.row["code"].clone()));
    }
    assert_eq!(codes, ["A", "a", "B", "b"]);
}

#[tokio::test]
async fn related_pages_order_rows_sharing_a_null_primary_key() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("null_keys.db");
    execute(
        &path,
        "CREATE TABLE parent (id INTEGER PRIMARY KEY);
         INSERT INTO parent VALUES (1);
         CREATE TABLE fallback (code TEXT PRIMARY KEY, child_id INTEGER NOT NULL UNIQUE,
           parent_id INTEGER REFERENCES parent(id));
         INSERT INTO fallback VALUES (NULL, 3, 1), (NULL, 1, 1), ('a', 9, 1), (NULL, 2, 1);
         CREATE TABLE keyless (code TEXT PRIMARY KEY, n TEXT, parent_id INTEGER REFERENCES parent(id));
         INSERT INTO keyless VALUES (NULL, 'c', 1), (NULL, 'a', 1), ('a', 'z', 1), (NULL, 'b', 1);",
    )
    .await;
    let (source, schema) = open(&path).await;
    for (child, column, expected) in [
        (
            "fallback",
            "child_id",
            [json!(1), json!(2), json!(3), json!(9)],
        ),
        (
            "keyless",
            "n",
            [json!("a"), json!("b"), json!("c"), json!("z")],
        ),
    ] {
        let rel = relation(&schema, child, "parent_id");
        let mut seen = Vec::new();
        for offset in 0..4 {
            let page = related(
                &source,
                &schema,
                "c1:main.parent",
                &key(json!({"id": 1})),
                rel,
                Direction::Incoming,
                Page {
                    limit: Some(1),
                    offset,
                },
            )
            .await
            .unwrap()
            .unwrap();
            seen.extend(page.rows.iter().map(|r| r.row[column].clone()));
        }
        assert_eq!(seen, expected, "{child}");
    }
}

#[tokio::test]
async fn non_utf8_references_are_matched() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("utf8.db");
    execute(
        &path,
        "PRAGMA foreign_keys = ON;
         CREATE TABLE target (id INTEGER PRIMARY KEY, code TEXT COLLATE NOCASE UNIQUE);
         INSERT INTO target VALUES (1, CAST(x'ff61' AS TEXT)), (2, CAST(x'ff62' AS TEXT));
         CREATE TABLE pointer (id INTEGER PRIMARY KEY, target_code TEXT REFERENCES target(code));
         INSERT INTO pointer VALUES (1, CAST(x'ff41' AS TEXT)), (2, CAST(x'ff61' AS TEXT));
         CREATE TABLE pair (a TEXT, b TEXT, PRIMARY KEY (a, b));
         INSERT INTO pair VALUES (CAST(x'ff' AS TEXT), 'x');
         CREATE TABLE pair_ref (id INTEGER PRIMARY KEY, a TEXT, b TEXT,
           FOREIGN KEY (a, b) REFERENCES pair(a, b));
         INSERT INTO pair_ref VALUES (1, CAST(x'ff' AS TEXT), 'x'), (2, CAST(x'ff' AS TEXT), NULL);
         CREATE TABLE mixed (id INTEGER PRIMARY KEY, a TEXT COLLATE NOCASE, b TEXT, UNIQUE (a, b));
         INSERT INTO mixed VALUES (1, CAST(x'ff61' AS TEXT), '1'), (2, CAST(x'ff61' AS TEXT), '01');
         CREATE TABLE mixed_ref (id INTEGER PRIMARY KEY, a TEXT, b INTEGER,
           FOREIGN KEY (a, b) REFERENCES mixed(a, b));
         INSERT INTO mixed_ref VALUES (1, CAST(x'ff41' AS TEXT), 1);",
    )
    .await;
    let (source, schema) = open(&path).await;
    // Text that is not valid UTF-8 matches under the referenced column's collation.
    let rel = declared(&schema, "pointer", "target_code");
    let found = both_ways(&source, &schema, rel, ("pointer", 1), ("target", 1)).await;
    assert_eq!(found, [(1, 1), (2, 2)]);
    let found = both_ways(&source, &schema, rel, ("pointer", 1), ("target", 2)).await;
    assert_eq!(found[1], (0, 0));
    // A composite reference with a NULL component matches nothing, whatever its other values.
    let pair = schema
        .relations
        .iter()
        .find(|r| r.from.entity == "c1:main.pair_ref")
        .unwrap();
    for (id, expected) in [(1, 1), (2, 0)] {
        let page = related(
            &source,
            &schema,
            "c1:main.pair_ref",
            &key(json!({"id": id})),
            &pair.id,
            Direction::Outgoing,
            Page::default(),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            (page.total, page.rows.len()),
            (expected, expected as usize),
            "{id}"
        );
    }
    let mixed = schema
        .relations
        .iter()
        .find(|r| r.from.entity == "c1:main.mixed_ref" && r.from.columns == ["a", "b"])
        .unwrap();
    assert_unavailable(&source, &schema, &mixed.id).await;
}

#[tokio::test]
async fn utf16_foreign_key_compares_stored_columns() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("utf16.db");
    execute(
        &path,
        "PRAGMA encoding='UTF-16le'; PRAGMA foreign_keys=ON;
        CREATE TABLE p(id INTEGER PRIMARY KEY, k TEXT UNIQUE);
        CREATE TABLE c(id INTEGER PRIMARY KEY, k TEXT REFERENCES p(k));
        INSERT INTO p VALUES (1,CAST(x'00D84100' AS TEXT)), (2,CAST(x'00D841DC' AS TEXT));
        INSERT INTO c SELECT * FROM p WHERE id=1;",
    )
    .await;
    let (source, schema) = open(&path).await;
    let rel = declared(&schema, "c", "k");
    for (table, id, direction, expected) in [
        ("c", 1, Direction::Outgoing, vec![1]),
        ("p", 1, Direction::Incoming, vec![1]),
        ("p", 2, Direction::Incoming, vec![]),
    ] {
        let page = related(
            &source,
            &schema,
            &format!("c1:main.{table}"),
            &key(json!({"id": id})),
            rel,
            direction,
            Page::default(),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(page.total, expected.len() as i64);
        assert_eq!(
            page.rows
                .iter()
                .map(|r| r.row["id"].as_i64().unwrap())
                .collect::<Vec<_>>(),
            expected
        );
    }
}

#[tokio::test]
async fn utf16_text_keys_that_may_read_back_merged_are_withheld() {
    // An unpaired surrogate then 'A', and the valid pair for U+10041. SQLite reads both as U+10041,
    // so neither key could reopen its own row. UTF-8 databases store the text unconverted.
    for (encoding, parents) in [
        ("UTF-16le", Some(("00D84100", "00D841DC"))),
        ("UTF-16be", Some(("D8000041", "D800DC41"))),
        ("UTF-8", None),
    ] {
        let dir = tempdir().unwrap();
        let path = dir.path().join("keys.db");
        let merged = parents.is_some();
        let parents = match parents {
            Some((a, b)) => {
                format!("(CAST(x'{a}' AS TEXT), 1, 'needle'), (CAST(x'{b}' AS TEXT), 2, 'needle')")
            }
            None => "(char(0x10041), 2, 'needle')".to_owned(),
        };
        execute(
            &path,
            &format!(
                "PRAGMA encoding='{encoding}'; PRAGMA foreign_keys=ON;
                CREATE TABLE p(k TEXT PRIMARY KEY, label INTEGER, note TEXT);
                CREATE TABLE c(id INTEGER PRIMARY KEY, k TEXT REFERENCES p(k));
                INSERT INTO p VALUES {parents};
                INSERT INTO c SELECT label, k FROM p;"
            ),
        )
        .await;
        let (source, schema) = open(&path).await;
        let labels: &[i64] = if merged { &[1, 2] } else { &[2] };
        for &label in labels {
            let page = related(
                &source,
                &schema,
                "c1:main.c",
                &key(json!({"id": label})),
                declared(&schema, "c", "k"),
                Direction::Outgoing,
                Page::default(),
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(page.total, 1, "{encoding}");
            assert_eq!(page.rows[0].row["label"], label, "{encoding}");
            assert_eq!(page.rows[0].row["k"], "\u{10041}", "{encoding}");
            assert_eq!(page.rows[0].key.is_none(), merged, "{encoding}");
        }
        let hits = search(&[(&source, &schema)], "needle", None)
            .await
            .unwrap()
            .hits;
        assert_eq!(hits.len(), labels.len(), "{encoding}");
        assert!(
            hits.iter().all(|h| h.row.key.is_none() == merged),
            "{encoding}"
        );
        let reopened = row(
            &source,
            &schema,
            "c1:main.p",
            &key(json!({"k": "\u{10041}"})),
        )
        .await
        .unwrap();
        assert_eq!(
            reopened.map(|r| r.row["label"].clone()),
            (!merged).then(|| json!(2)),
            "{encoding}"
        );
    }
}

#[tokio::test]
async fn inferred_text_matches_exactly_in_both_directions() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("inferred.db");
    execute(
        &path,
        "CREATE TABLE users(id TEXT COLLATE NOCASE, PRIMARY KEY(id COLLATE BINARY));
        INSERT INTO users VALUES ('a'), ('A');
        CREATE TABLE child(id INTEGER PRIMARY KEY, user_id TEXT COLLATE NOCASE);
        INSERT INTO child VALUES (1, 'a'), (2, 'A');",
    )
    .await;
    let (source, schema) = open(&path).await;
    let rel = relation(&schema, "child", "user_id");
    for (id, name) in [(1, "a"), (2, "A")] {
        for (entity, direction, from, to) in [
            ("child", Direction::Outgoing, json!(id), json!(name)),
            ("users", Direction::Incoming, json!(name), json!(id)),
        ] {
            let page = related(
                &source,
                &schema,
                &format!("c1:main.{entity}"),
                &key(json!({"id": from})),
                rel,
                direction,
                Page::default(),
            )
            .await
            .unwrap()
            .unwrap();
            assert_eq!(page.total, 1);
            assert_eq!(page.rows.len(), 1);
            assert_eq!(page.rows[0].row["id"], to);
        }
    }
}

#[tokio::test]
async fn utf16_database_reads_text_as_utf8() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("utf16.db");
    execute(
        &path,
        "PRAGMA encoding = 'UTF-16le';
         CREATE TABLE city (name TEXT PRIMARY KEY);
         INSERT INTO city VALUES ('Zürich');
         CREATE TABLE person (id INTEGER PRIMARY KEY, city_name TEXT REFERENCES city(name), note TEXT);
         INSERT INTO person VALUES (1, 'Zürich', 'héllo');",
    )
    .await;
    let (source, schema) = open(&path).await;
    let city = key(json!({"name": "Zürich"}));
    let found = row(&source, &schema, "c1:main.city", &city)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(found.key, Some(city.clone()));
    let page = related(
        &source,
        &schema,
        "c1:main.city",
        &city,
        relation(&schema, "person", "city_name"),
        Direction::Incoming,
        Page::default(),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(page.total, 1);
    assert_eq!(page.rows[0].row["note"], "héllo");
    assert_eq!(page.rows[0].row["city_name"], "Zürich");
}

#[tokio::test]
async fn sqlite_page_width_error_is_returned() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("wide.db");
    // The existing fallback order needs two sort terms for every column of a keyless table.
    let extra = (0..1000)
        .map(|i| format!("c{i}"))
        .collect::<Vec<_>>()
        .join(", ");
    execute(
        &path,
        &format!(
            "CREATE TABLE p (id INTEGER PRIMARY KEY); INSERT INTO p VALUES (1);
        CREATE TABLE c (p_id INTEGER REFERENCES p(id), {extra}); INSERT INTO c(p_id) VALUES (1);"
        ),
    )
    .await;
    let (source, schema) = open(&path).await;
    let one = key(json!({"id": 1}));
    let groups = neighbors(&source, &schema, "c1:main.p", &one)
        .await
        .unwrap()
        .unwrap()
        .groups;
    assert_eq!(groups[0].count, 1);
    assert!(matches!(
        related(
            &source,
            &schema,
            "c1:main.p",
            &one,
            &groups[0].relation,
            Direction::Incoming,
            Page::default()
        )
        .await,
        Err(ExploreError::Source(SourceError::Query(_)))
    ));
}

#[tokio::test]
async fn count_timeout_reports_minus_one() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("slow.db");
    execute(
        &path,
        "CREATE TABLE parent (id INTEGER PRIMARY KEY);
         INSERT INTO parent VALUES (1);
         CREATE VIEW slow AS WITH RECURSIVE seq(parent_id) AS
           (SELECT 1 UNION ALL SELECT parent_id + 1 FROM seq WHERE parent_id < 1000000000)
         SELECT parent_id FROM seq;",
    )
    .await;
    let spec = format!("sqlite://{}", path.display()).parse().unwrap();
    let source = Source::connect_with_timeout(&spec, Duration::from_millis(200))
        .await
        .unwrap();
    let mut tables = source.introspect().await.unwrap();
    // Views are not introspected, so describe the slow view as a referencing table.
    tables.push(RawTable {
        schema: "main".into(),
        name: "slow".into(),
        columns: vec![RawColumn {
            mixed_integer_text_storage: false,
            name: "parent_id".into(),
            sql_type: "INTEGER".into(),
            nullable: false,
        }],
        primary_key: vec![],
        unique_constraints: vec![],
        foreign_keys: vec![RawForeignKey {
            columns: vec!["parent_id".into()],
            target_schema: "main".into(),
            target_table: "parent".into(),
            target_columns: vec!["id".into()],
        }],
        row_estimate: None,
        utf16_text: false,
    });
    let schema = infer_schema("c1", &tables);
    let one = key(json!({"id": 1}));
    let groups = neighbors(&source, &schema, "c1:main.parent", &one)
        .await
        .unwrap()
        .unwrap()
        .groups;
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0].count, -1);
    assert_eq!(
        related(
            &source,
            &schema,
            "c1:main.parent",
            &one,
            &groups[0].relation,
            Direction::Incoming,
            Page::default()
        )
        .await
        .err(),
        Some(ExploreError::Source(SourceError::Timeout))
    );
}

#[tokio::test]
async fn wide_lookup_reports_query_error() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("wide.db");
    let names = (0..501).map(|i| format!("k{i}")).collect::<Vec<_>>();
    let columns = names
        .iter()
        .map(|n| format!("{n} INTEGER"))
        .collect::<Vec<_>>()
        .join(",");
    let pk = names.join(",");
    execute(
        &path,
        &format!("CREATE TABLE p({columns}, PRIMARY KEY({pk}))"),
    )
    .await;
    let (source, schema) = open(&path).await;
    let key = names.into_iter().map(|n| (n, json!(1))).collect();
    assert!(matches!(
        row(&source, &schema, "c1:main.p", &key).await,
        Err(ExploreError::Source(SourceError::Query(_)))
    ));
}
