use rowtrail_core::{
    infer::infer_schema,
    schema::Schema,
    search::{QueryKind, search},
    source::Source,
};
use serde_json::{json, to_value};
use sqlx::{ConnectOptions, Connection, sqlite::SqliteConnectOptions};
use std::{path::Path, process::Command};
use tempfile::tempdir;

async fn open(path: &Path, id: &str) -> (Source, Schema) {
    let source = Source::connect(&format!("sqlite://{}", path.display()).parse().unwrap())
        .await
        .unwrap();
    let schema = infer_schema(id, &source.introspect().await.unwrap());
    (source, schema)
}
async fn execute(path: &Path, sql: &'static str) {
    let mut conn = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(true)
        .connect()
        .await
        .unwrap();
    sqlx::raw_sql(sql).execute(&mut conn).await.unwrap();
    conn.close().await.unwrap();
}

#[tokio::test]
async fn known_sample_email() {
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
    let (source, schema) = open(&path, "c1").await;
    let result = search(&[(&source, &schema)], " juan.perez@example.com ", None)
        .await
        .unwrap();
    assert_eq!(result.query_kind, QueryKind::Email);
    assert!(result.errors.is_empty());
    assert!(!result.truncated);
    let mut found: Vec<_> = result
        .hits
        .iter()
        .map(|h| (h.entity.as_str(), h.column.as_str()))
        .collect();
    found.sort_unstable();
    assert_eq!(
        found,
        [
            ("c1:main.accounts", "email"),
            ("c1:main.support_tickets", "contact_email"),
            ("c1:main.support_tickets", "contact_email"),
            ("c1:main.support_tickets", "contact_email")
        ]
    );
}

#[tokio::test]
async fn exact_precedes_literal_prefix_across_connections() {
    let dir = tempdir().unwrap();
    let p = dir.path().join("a");
    let q = dir.path().join("b");
    execute(&p,"CREATE TABLE letters(name TEXT); INSERT INTO letters VALUES ('a%_bc'),('abc'),('aZQ'),('a%_bc');").await;
    execute(&q,"CREATE TABLE codes(name TEXT COLLATE NOCASE, code TEXT NOT NULL UNIQUE); INSERT INTO codes VALUES ('A%_', 'exact');").await;
    let (a, sa) = open(&p, "a").await;
    let (b, sb) = open(&q, "b").await;
    let r = search(&[(&a, &sa), (&b, &sb)], "a%_", Some(3))
        .await
        .unwrap();
    assert_eq!(r.searched, 3);
    assert!(!r.truncated);
    assert!(r.errors.is_empty());
    let hits = to_value(&r.hits).unwrap();
    assert_eq!(
        hits[0],
        json!({"entity":"b:main.codes","column":"name","row":{"entity":"b:main.codes","key":{"code":"exact"},"label":"A%_","row":{"code":"exact","name":"A%_"}}})
    );
    assert_eq!(hits[1], hits[2]);
    assert_eq!(hits[1]["row"]["key"], json!(null));
    assert_eq!(hits[1]["row"]["label"], "a%_bc");
    let all = search(&[(&a, &sa), (&b, &sb)], "a%_", None).await.unwrap();
    assert_eq!(all.hits.len(), 3);
    assert!(!all.truncated);
}

#[tokio::test]
async fn limits_and_empty_query() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("limits");
    execute(&path,"CREATE TABLE t(val INTEGER); WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<501) INSERT INTO t SELECT 42 FROM n;").await;
    let (s, sc) = open(&path, "c").await;
    let sources = [(&s, &sc)];
    assert!(search(&sources, " \t", None).await.is_err());
    assert!(search(&sources, "42", Some(0)).await.is_err());
    for (limit, n) in [(None, 50), (Some(2000), 500), (Some(1), 1)] {
        let r = search(&sources, "42", limit).await.unwrap();
        assert_eq!(r.hits.len(), n);
        assert!(r.truncated);
        assert_eq!(r.searched, usize::from(n != 0));
    }
}

#[tokio::test]
async fn isolates_stale_table_and_reads_invalid_text() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("private.db");
    execute(&path,"CREATE TABLE a(email TEXT); CREATE TABLE b(email TEXT, name TEXT); INSERT INTO b VALUES ('secret@example.com',cast(x'ff' as text)); CREATE TABLE c(email TEXT); INSERT INTO c VALUES ('secret@example.com');").await;
    let (s, sc) = open(&path, "db").await;
    execute(&path, "DROP TABLE a;").await;
    let r = search(&[(&s, &sc)], "secret@example.com", None)
        .await
        .unwrap();
    assert_eq!(r.searched, 3);
    assert_eq!(r.hits.len(), 2);
    assert_eq!(r.hits[0].entity, "db:main.b");
    assert_eq!(
        r.hits[0].row.row["name"],
        json!({"$bytes": "/w==", "len": 1})
    );
    assert_eq!(r.hits[0].row.label, "B");
    assert_eq!(r.hits[1].entity, "db:main.c");
    assert_eq!(
        to_value(r.errors).unwrap(),
        json!([{"entity":"db:main.a","column":"email","message":"query failed"}])
    );
}

#[tokio::test]
async fn invalid_utf8_text_is_returned_as_binary() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("utf8.db");
    let mut conn = SqliteConnectOptions::new()
        .filename(&path)
        .create_if_missing(true)
        .connect()
        .await
        .unwrap();
    let long = "ff".repeat(70);
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE TABLE t (code TEXT PRIMARY KEY, name TEXT, note TEXT);
         INSERT INTO t VALUES ('ok', 'héllo', CAST(x'{long}' AS TEXT));
         INSERT INTO t VALUES (CAST(x'ff' AS TEXT), 'héllo', 'fine');
         CREATE TABLE f (code TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT);
         INSERT INTO f VALUES (CAST(x'ff' AS TEXT), 'a@example.com', 'héllo');
         CREATE TABLE ab (a TEXT, b TEXT, email TEXT NOT NULL UNIQUE, name TEXT, PRIMARY KEY (a, b));
         CREATE TABLE ba (a TEXT, b TEXT, email TEXT NOT NULL UNIQUE, name TEXT, PRIMARY KEY (b, a));
         INSERT INTO ab VALUES (NULL, CAST(x'ff' AS TEXT), 'bad@example.com', 'héllo'),
           (NULL, 'x', 'null@example.com', 'héllo');
         INSERT INTO ba SELECT * FROM ab;"
    )))
    .execute(&mut conn)
    .await
    .unwrap();
    conn.close().await.unwrap();
    let (s, sc) = open(&path, "db").await;
    let r = search(&[(&s, &sc)], "héllo", None).await.unwrap();
    assert!(r.errors.is_empty());
    assert_eq!(r.hits.len(), 7);
    // The invalid primary key is the chosen key, so the valid unique key does not replace it.
    let fallback = r.hits.iter().find(|h| h.entity == "db:main.f").unwrap();
    assert_eq!(fallback.row.key, None);
    // In either column order, a NULL beside invalid text does not hand the row its unique key.
    for entity in ["db:main.ab", "db:main.ba"] {
        let key = |email: &str| {
            let hit = r
                .hits
                .iter()
                .find(|h| h.entity == entity && h.row.row["email"] == email)
                .unwrap();
            to_value(&hit.row.key).unwrap()
        };
        assert_eq!(key("bad@example.com"), json!(null), "{entity}");
        assert_eq!(
            key("null@example.com"),
            json!({"email": "null@example.com"}),
            "{entity}"
        );
    }
    let valid = &r
        .hits
        .iter()
        .find(|h| h.entity == "db:main.t" && h.row.row["code"] == "ok")
        .unwrap()
        .row;
    assert_eq!(to_value(&valid.key).unwrap(), json!({"code": "ok"}));
    assert_eq!(valid.row["name"], "héllo");
    assert_eq!(
        valid.row["note"],
        json!({"$bytes": "/".repeat(85) + "w==", "len": 70})
    );
    let invalid = &r
        .hits
        .iter()
        .find(|h| h.entity == "db:main.t" && h.row.row["code"] != "ok")
        .unwrap()
        .row;
    assert_eq!(invalid.key, None);
    assert_eq!(invalid.row["code"], json!({"$bytes": "/w==", "len": 1}));
    assert_eq!(invalid.row["name"], "héllo");
    assert_eq!(invalid.row["note"], "fine");
}

#[tokio::test]
async fn row_cells_keys_and_labels() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("cells");
    execute(&path,"CREATE TABLE t(id INTEGER, seq INTEGER, email TEXT, name TEXT, a BIGINT,b BIGINT,c BIGINT,payload BLOB,cost DECIMAL(8,2), created TIMESTAMP, meta JSON, PRIMARY KEY(id,seq)); INSERT INTO t VALUES (9007199254740993,1,'r@example.org',NULL,-9007199254740993,9007199254740992,-9007199254740992,zeroblob(70),7.25,'2026-01-02 12:34:56','{\"key\":true}');").await;
    let (s, sc) = open(&path, "db").await;
    let r = search(&[(&s, &sc)], "r@example.org", None).await.unwrap();
    let hit = &r.hits[0].row;
    assert_eq!(hit.label, "T");
    assert_eq!(
        to_value(&hit.key).unwrap(),
        json!({"id":"9007199254740993","seq":1})
    );
    assert_eq!(hit.row["a"], "-9007199254740993");
    assert_eq!(hit.row["b"], json!(9007199254740992_i64));
    assert_eq!(hit.row["c"], json!(-9007199254740992_i64));
    assert_eq!(
        hit.row["payload"],
        json!({"$bytes":format!("{}==","A".repeat(86)),"len":70})
    );
    assert_eq!(hit.row["name"], json!(null));
    assert_eq!(hit.row["cost"], "7.25");
    assert_eq!(hit.row["created"], "2026-01-02T12:34:56");
    assert_eq!(hit.row["meta"], json!({"key":true}));
}

#[tokio::test]
async fn prefix_page_allows_for_rows_already_returned() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("overlap");
    execute(&path,"CREATE TABLE t(name TEXT COLLATE NOCASE); INSERT INTO t VALUES ('A'), ('a'), ('aaa'), ('abc');").await;
    let (s, sc) = open(&path, "c").await;
    let r = search(&[(&s, &sc)], "a", Some(3)).await.unwrap();
    assert!(r.truncated);
    assert_eq!(r.hits.len(), 3);
    assert_eq!(r.hits[2].row.label, "aaa");
    assert_eq!(r.searched, 1);
}

#[tokio::test]
async fn nul_in_prefix_reports_partial_failure_and_preserves_exact_hits() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("nul");
    execute(
        &path,
        "CREATE TABLE t(name TEXT); INSERT INTO t VALUES ('name'),('name'||char(0)||'suffix');",
    )
    .await;
    let (s, sc) = open(&path, "c").await;
    let r = search(&[(&s, &sc)], "name\0suffix", None).await.unwrap();
    assert_eq!(r.hits.len(), 1);
    assert_eq!(r.hits[0].row.label, "name\0suffix");
    assert_eq!(r.errors.len(), 1);
}

#[tokio::test]
async fn integer_affinity_compares_integer_and_numeric_text_parameters() {
    use rowtrail_core::query::{Predicate, ReadQuery, Value};
    let dir = tempdir().unwrap();
    let path = dir.path().join("affinity");
    execute(
        &path,
        "CREATE TABLE numbers(n INTEGER); INSERT INTO numbers VALUES (42);",
    )
    .await;
    let (source, _) = open(&path, "c").await;
    for (value, count) in [
        (Value::Integer(42), 1),
        (Value::Text("0042".into()), 1),
        (Value::Text("42x".into()), 0),
    ] {
        let query = ReadQuery::rows("main", "numbers", vec!["n".into()], 1)
            .filter(Predicate::Equal("n".into(), value));
        assert_eq!(source.execute(&query).await.unwrap().len(), count);
    }
}

#[tokio::test]
async fn every_key_finds_its_row_with_the_stored_timestamp() {
    use rowtrail_core::query::{Predicate, ReadQuery, Value};
    let dir = tempdir().unwrap();
    let path = dir.path().join("keys");
    execute(&path,"CREATE TABLE events(ts TIMESTAMP, code TEXT, email TEXT, PRIMARY KEY(ts,code)) WITHOUT ROWID;
        INSERT INTO events VALUES ('2026-01-02 12:34:56','one','r@example.org'),('abcdefghij klm','two','r@example.org'),('2026-01-02 abc','three','r@example.org');").await;
    let (source, schema) = open(&path, "c").await;
    let hits = search(&[(&source, &schema)], "r@example.org", None)
        .await
        .unwrap()
        .hits;
    assert_eq!(hits.len(), 3);
    for hit in hits {
        let key = hit.row.key.unwrap();
        assert_eq!(key.len(), 2);
        let mut query = ReadQuery::rows("main", "events", vec!["code".into()], 2);
        for (name, value) in &key {
            query = query.filter(Predicate::Equal(
                name.clone(),
                Value::Text(value.as_str().unwrap().into()),
            ));
        }
        let rows = source.execute(&query).await.unwrap();
        assert_eq!(
            rows,
            vec![vec![(
                "code".into(),
                Value::Text(hit.row.row["code"].as_str().unwrap().into())
            )]]
        );
        let expected = match hit.row.row["code"].as_str().unwrap() {
            "one" => "2026-01-02T12:34:56",
            "two" => "abcdefghij klm",
            "three" => "2026-01-02 abc",
            _ => unreachable!(),
        };
        assert_eq!(hit.row.row["ts"], expected);
    }
}

#[tokio::test]
async fn mixed_storage_big_integer_and_text_keys_are_ambiguous() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("mixed");
    execute(&path, "CREATE TABLE untyped(k PRIMARY KEY, email TEXT);
        CREATE TABLE blobs(k BLOB PRIMARY KEY, email TEXT);
        CREATE TABLE explicit_empty(k \"\" PRIMARY KEY, email TEXT);
        CREATE TABLE anything(k ANY PRIMARY KEY, email TEXT) STRICT;
        INSERT INTO untyped VALUES (9007199254740993,'r@example.org'),('9007199254740993','r@example.org');
        INSERT INTO explicit_empty VALUES (9007199254740993,'r@example.org');
        INSERT INTO blobs SELECT * FROM untyped;
        INSERT INTO anything SELECT * FROM untyped;").await;
    let (source, schema) = open(&path, "c").await;
    let result = search(&[(&source, &schema)], "r@example.org", None)
        .await
        .unwrap();
    assert!(result.errors.is_empty());
    for (table, count) in [
        ("untyped", 2),
        ("blobs", 2),
        ("anything", 2),
        ("explicit_empty", 1),
    ] {
        let hits: Vec<_> = result
            .hits
            .iter()
            .filter(|h| h.entity == format!("c:main.{table}"))
            .collect();
        assert_eq!(hits.len(), count);
        for hit in hits {
            assert_eq!(hit.row.key, None, "{table}");
        }
    }
}

#[tokio::test]
async fn reordered_partial_projection_uses_each_columns_metadata() {
    use rowtrail_core::{query::ReadQuery, row::RowRef};
    let dir = tempdir().unwrap();
    let path = dir.path().join("projected");
    execute(
        &path,
        "CREATE TABLE mixed(unused TEXT, decoy INTEGER, k PRIMARY KEY, ts DATETIME);
        CREATE TABLE integers(unused TEXT, decoy, k INTEGER PRIMARY KEY, ts DATETIME);
        INSERT INTO mixed(k, ts) VALUES (9007199254740993, '2026-01-02 12:34:56');
        INSERT INTO integers(k, ts) SELECT k, ts FROM mixed;",
    )
    .await;
    let (source, schema) = open(&path, "c").await;
    assert_eq!(schema.entities.len(), 2);
    for entity in &schema.entities {
        let query = ReadQuery::rows("main", &entity.table, vec!["ts".into(), "k".into()], 1);
        let values = source.execute(&query).await.unwrap().pop().unwrap();
        let row = RowRef::from_row(entity, values);
        let expected = match entity.table.as_str() {
            "integers" => json!({"k":"9007199254740993"}),
            "mixed" => json!(null),
            _ => unreachable!(),
        };
        assert_eq!(to_value(row.key).unwrap(), expected, "{}", entity.table);
        assert_eq!(row.row.len(), 2);
        assert_eq!(row.row["ts"], "2026-01-02T12:34:56");
    }
}

#[tokio::test]
async fn integer_affinity_retains_big_integer_keys() {
    use rowtrail_core::query::{Predicate, ReadQuery, Value};
    let dir = tempdir().unwrap();
    let path = dir.path().join("integers");
    execute(
        &path,
        "CREATE TABLE integers(k INTEGER PRIMARY KEY, email TEXT);
        CREATE TABLE numeric_keys(k NUMERIC PRIMARY KEY, email TEXT);
        CREATE TABLE ordinary_any(k ANY PRIMARY KEY, email TEXT);
        INSERT INTO integers VALUES ('9007199254740993','r@example.org');
        INSERT INTO numeric_keys VALUES ('9007199254740993','r@example.org');
        INSERT INTO ordinary_any VALUES ('9007199254740993','r@example.org');",
    )
    .await;
    let (source, schema) = open(&path, "c").await;
    let result = search(&[(&source, &schema)], "r@example.org", None)
        .await
        .unwrap();
    assert!(result.errors.is_empty());
    assert_eq!(result.hits.len(), 3);
    for hit in result.hits {
        let key = hit.row.key.unwrap();
        assert_eq!(key["k"], "9007199254740993");
        let table = hit.entity.strip_prefix("c:main.").unwrap();
        let query = ReadQuery::rows("main", table, vec!["k".into()], 2).filter(Predicate::Equal(
            "k".into(),
            Value::Text(key["k"].as_str().unwrap().into()),
        ));
        assert_eq!(
            source.execute(&query).await.unwrap(),
            vec![vec![("k".into(), Value::Integer(9007199254740993))]]
        );
    }
}

#[tokio::test]
async fn integral_real_and_integer_keys_round_trip() {
    use rowtrail_core::query::{Predicate, ReadQuery, Value};
    let dir = tempdir().unwrap();
    let path = dir.path().join("numeric");
    execute(
        &path,
        "CREATE TABLE reals(k PRIMARY KEY, email TEXT);
        CREATE TABLE integers(k PRIMARY KEY, email TEXT);
        INSERT INTO reals VALUES (1.0, 'r@example.org');
        INSERT OR IGNORE INTO reals VALUES (1, 'other@example.org');
        INSERT INTO integers VALUES (1, 'r@example.org');
        INSERT OR IGNORE INTO integers VALUES (1.0, 'other@example.org');",
    )
    .await;
    let (source, schema) = open(&path, "c").await;
    let result = search(&[(&source, &schema)], "r@example.org", None)
        .await
        .unwrap();
    assert_eq!(result.hits.len(), 2);
    for hit in result.hits {
        let table = hit.entity.strip_prefix("c:main.").unwrap();
        let stored = source
            .execute(&ReadQuery::rows("main", table, vec!["k".into()], 2))
            .await
            .unwrap();
        assert_eq!(stored.len(), 1, "equal integer and real keys must conflict");
        let key = hit.row.key.unwrap();
        let literal = key["k"].to_string();
        let (expected, value) = match table {
            "reals" => ("1.0", Value::Float(key["k"].as_f64().unwrap())),
            "integers" => ("1", Value::Integer(key["k"].as_i64().unwrap())),
            _ => unreachable!(),
        };
        assert_eq!(literal, expected);
        let query = ReadQuery::rows("main", table, vec!["k".into()], 2)
            .filter(Predicate::Equal("k".into(), value.clone()));
        assert_eq!(
            source.execute(&query).await.unwrap(),
            vec![vec![("k".into(), value)]]
        );
    }
}

#[tokio::test]
async fn infinite_primary_keys_produce_keyless_hits() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("infinities");
    execute(
        &path,
        "CREATE TABLE t(k REAL PRIMARY KEY, d DECIMAL, u, tag TEXT, email TEXT DEFAULT 'r@example.org');
         INSERT INTO t(k,d,u,tag) VALUES (9e999,9e999,9e999,'positive'), (-9e999,-9e999,-9e999,'negative'), ('Infinity',NULL,NULL,'text');",
    )
    .await;
    let (source, schema) = open(&path, "c").await;
    let result = search(&[(&source, &schema)], "r@example.org", None)
        .await
        .unwrap();
    assert!(result.errors.is_empty());
    assert_eq!(result.hits.len(), 3);
    for hit in result.hits {
        if hit.row.row["tag"] == "text" {
            assert_eq!(hit.row.row["k"], "Infinity");
            assert_eq!(to_value(hit.row.key).unwrap(), json!({"k":"Infinity"}));
        } else {
            assert_eq!(hit.row.key, None);
            let spelling = if hit.row.row["tag"] == "positive" {
                "Infinity"
            } else {
                "-Infinity"
            };
            assert_eq!(hit.row.row["k"], spelling);
            assert_eq!(hit.row.row["d"], spelling);
            assert_eq!(hit.row.row["u"], json!(null));
        }
    }
}

#[tokio::test]
async fn null_primary_keys_use_the_shortest_nonnullable_unique_key() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("unique");
    execute(&path,"CREATE TABLE t(pk TEXT PRIMARY KEY, a TEXT UNIQUE, b TEXT NOT NULL UNIQUE, c TEXT NOT NULL, d TEXT NOT NULL, email TEXT, UNIQUE(c,d));
        INSERT INTO t VALUES (NULL,'nullable1','one','x','1','r@example.org'),(NULL,'nullable2','two','x','2','r@example.org');").await;
    let (source, schema) = open(&path, "c").await;
    let hits = search(&[(&source, &schema)], "r@example.org", None)
        .await
        .unwrap()
        .hits;
    assert_eq!(hits.len(), 2);
    for hit in hits {
        assert_eq!(
            to_value(hit.row.key).unwrap(),
            json!({"b":hit.row.row["b"]})
        );
    }
}

#[tokio::test]
async fn untyped_columns_match_the_bound_storage_class() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("untyped");
    execute(&path,"CREATE TABLE un(email,name); INSERT INTO un VALUES ('a@example.org','Joseph'),('2001-02-03','ffffffff-ffff-ffff-ffff-ffffffffffff'),(42,1.25),('42','1.25');").await;
    let (source, schema) = open(&path, "c").await;
    for (q, col, value) in [
        ("a@example.org", "email", json!("a@example.org")),
        ("2001-02-03", "email", json!("2001-02-03")),
        (
            "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF",
            "name",
            json!("ffffffff-ffff-ffff-ffff-ffffffffffff"),
        ),
        ("Jos", "name", json!("Joseph")),
        ("42", "email", json!(42)),
        ("1.25", "name", json!(1.25)),
    ] {
        let r = search(&[(&source, &schema)], q, None).await.unwrap();
        assert_eq!(r.searched, 2);
        assert_eq!(r.hits.len(), 1, "{q}");
        assert_eq!(r.hits[0].column, col);
        assert_eq!(r.hits[0].row.row[col], value);
    }
}

#[tokio::test]
async fn uuid_spelling_passes_preserve_keyless_duplicates_under_collation() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("uuid");
    execute(&path,"CREATE TABLE items(uuid TEXT); CREATE TABLE others(uuid TEXT COLLATE NOCASE);
        INSERT INTO items VALUES ('ABcd0000-0000-0000-0000-000000000000'),('abcd0000-0000-0000-0000-000000000000'),('ABCD0000-0000-0000-0000-000000000000');
        INSERT INTO others VALUES ('abcd0000-0000-0000-0000-000000000000'),('abcd0000-0000-0000-0000-000000000000');").await;
    let (source, schema) = open(&path, "c").await;
    for (q, count) in [
        ("ABcd0000-0000-0000-0000-000000000000", 5),
        ("ABCD0000-0000-0000-0000-000000000000", 4),
    ] {
        let r = search(&[(&source, &schema)], q, Some(count)).await.unwrap();
        assert_eq!(r.hits.len(), count as usize);
        assert!(!r.truncated);
        assert!(r.errors.is_empty());
        assert_eq!(r.searched, 2);
        assert_eq!(
            r.hits
                .iter()
                .filter(|h| h.entity == "c:main.others")
                .count(),
            2
        );
    }
}

#[tokio::test]
async fn binary_keys_must_fit_the_preview() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use rowtrail_core::query::{Predicate, ReadQuery, Value};
    let dir = tempdir().unwrap();
    let path = dir.path().join("binary");
    execute(
        &path,
        "CREATE TABLE t(k BLOB PRIMARY KEY, email TEXT);
        INSERT INTO t VALUES (zeroblob(64), 'r@example.org'), (zeroblob(65), 'r@example.org');",
    )
    .await;
    let (source, schema) = open(&path, "c").await;
    let hits = search(&[(&source, &schema)], "r@example.org", None)
        .await
        .unwrap()
        .hits;
    assert_eq!(hits.len(), 2);
    for hit in hits {
        let preview = &hit.row.row["k"];
        assert_eq!(
            STANDARD
                .decode(preview["$bytes"].as_str().unwrap())
                .unwrap(),
            [0; 64]
        );
        if preview["len"] == 65 {
            assert_eq!(hit.row.key, None);
        } else {
            assert_eq!(preview["len"], 64);
            let key = hit.row.key.unwrap();
            let bytes = STANDARD
                .decode(key["k"]["$bytes"].as_str().unwrap())
                .unwrap();
            let query = ReadQuery::rows("main", "t", vec!["k".into()], 2)
                .filter(Predicate::Equal("k".into(), Value::Bytes(bytes)));
            assert_eq!(
                source.execute(&query).await.unwrap(),
                vec![vec![("k".into(), Value::Bytes(vec![0; 64]))]]
            );
        }
    }
}

#[tokio::test]
async fn only_complete_calendar_timestamps_change_separator() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("times");
    execute(
        &path,
        "CREATE TABLE t(k DATETIME PRIMARY KEY, email TEXT DEFAULT 'r@example.org');
        INSERT INTO t(k) VALUES ('2000-02-29 23:59:59'),
        ('2024-01-01 10:00'),
        ('2024-02-30 10:00:00'),
        ('1900-02-29 00:00:00'),
        ('2024-01-01 24:00:00'),
        ('2024-01-01 10:60:00'),
        ('2024-01-01 10:00:60'),
        ('2024-01-01 10:00:00.123'),
        ('2024-01-01 10:00:00Z'),
        ('2024-01-01 10:00:00 extra'),
        ('2024-01-01'),(1704067200),(2460310.5);",
    )
    .await;
    let (source, schema) = open(&path, "c").await;
    let hits = search(&[(&source, &schema)], "r@example.org", None)
        .await
        .unwrap()
        .hits;
    assert_eq!(hits.len(), 13);
    for hit in hits {
        let raw = &hit.row.key.unwrap()["k"];
        if raw == "2000-02-29 23:59:59" {
            assert_eq!(hit.row.row["k"], "2000-02-29T23:59:59");
        } else {
            assert_eq!(&hit.row.row["k"], raw);
        }
    }
}

#[tokio::test]
async fn nested_json_integers_keep_their_exact_digits() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("json");
    execute(&path,r#"CREATE TABLE t(id INTEGER PRIMARY KEY, v JSON, email TEXT DEFAULT 'r@example.org');
        INSERT INTO t(v) VALUES ('{"a":[9007199254740992,9007199254740993,-9007199254740993,-9223372036854775808,18446744073709551615,{"n":123456789012345678901234567890}],"b":[1e20,2.0]}'),
        ('{123456789012345678901234567890:0}');"#).await;
    let (source, schema) = open(&path, "c").await;
    let hits = search(&[(&source, &schema)], "r@example.org", None)
        .await
        .unwrap()
        .hits;
    assert_eq!(hits.len(), 2);
    for hit in hits {
        if hit.row.row["id"] == 1 {
            assert_eq!(
                hit.row.row["v"],
                json!({"a":[9007199254740992i64,"9007199254740993","-9007199254740993","-9223372036854775808","18446744073709551615",{"n":"123456789012345678901234567890"}],"b":[1e20,2.0]})
            );
        } else {
            assert_eq!(hit.row.row["v"], "{123456789012345678901234567890:0}");
        }
    }
}

#[tokio::test]
async fn digits_match_original_text_and_numeric_value() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("digits");
    execute(&path,"CREATE TABLE t(code TEXT, n INTEGER, u);
        INSERT INTO t VALUES ('0042',42,'0042'),
        ('0042x',NULL,NULL),('-5',NULL,NULL),('3.14',NULL,NULL),('123456789012345678901',NULL,NULL),('123456789012345678901x',NULL,NULL);").await;
    let (s, sc) = open(&path, "c").await;
    for (q, expected) in [
        (" 0042 ", vec!["code", "n"]),
        ("42", vec!["n"]),
        ("-5", vec![]),
        ("3.14", vec![]),
        ("123456789012345678901", vec!["code"]),
    ] {
        let r = search(&[(&s, &sc)], q, None).await.unwrap();
        let mut cols: Vec<_> = r.hits.iter().map(|h| h.column.as_str()).collect();
        cols.sort();
        assert_eq!(cols, expected, "{q}");
    }
}

#[tokio::test]
async fn numeric_queries_skip_booleans() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("bool");
    execute(
        &path,
        "CREATE TABLE t(b BOOLEAN, active INTEGER, n INTEGER);
        INSERT INTO t VALUES (1,1,1);",
    )
    .await;
    let (s, sc) = open(&path, "c").await;
    let r = search(&[(&s, &sc)], "1", None).await.unwrap();
    assert_eq!(
        r.hits.iter().map(|h| h.column.as_str()).collect::<Vec<_>>(),
        ["n"]
    );
}

#[tokio::test]
async fn date_matches_whole_day_in_datetime_columns() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("day");
    execute(&path,"CREATE TABLE t(id INTEGER PRIMARY KEY, ts DATETIME COLLATE RTRIM, d DATE);
        INSERT INTO t(ts,d) VALUES ('2024-01-01 00:00:00','2024-01-01'),
        ('2024-01-01T23:59:59','2024-01-01T23:59:59'),
        ('2024-01-01',NULL),('2024-01-02 00:00:00',NULL),('2023-12-31 23:59:59',NULL),(1704067200,NULL),(2460310.5,NULL);").await;
    let (s, sc) = open(&path, "c").await;
    let r = search(&[(&s, &sc)], "2024-01-01", None).await.unwrap();
    assert_eq!(r.searched, 2);
    let mut exact: Vec<_> = r
        .hits
        .iter()
        .take(2)
        .map(|h| (h.column.as_str(), h.row.row["id"].as_i64().unwrap()))
        .collect();
    exact.sort_unstable();
    assert_eq!(exact, [("d", 1), ("ts", 3)]);
    let mut ids: Vec<_> = r
        .hits
        .iter()
        .filter(|h| h.column == "ts")
        .map(|h| h.row.row["id"].as_i64().unwrap())
        .collect();
    ids.sort();
    assert_eq!(ids, [1, 2, 3]);
    assert_eq!(r.hits.len(), 4);
}

#[tokio::test]
async fn date_search_returns_bare_date_before_timestamp() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("day-order");
    execute(
        &path,
        "CREATE TABLE t(id INTEGER PRIMARY KEY, ts DATETIME);
        INSERT INTO t(ts) VALUES ('2024-01-01 08:00:00'), ('2024-01-01');",
    )
    .await;
    let (source, schema) = open(&path, "c").await;
    for (limit, expected) in [(1, &[2][..]), (2, &[2, 1][..])] {
        let result = search(&[(&source, &schema)], "2024-01-01", Some(limit))
            .await
            .unwrap();
        let ids: Vec<_> = result
            .hits
            .iter()
            .map(|hit| hit.row.row["id"].as_i64().unwrap())
            .collect();
        assert_eq!(ids, expected);
        assert_eq!(result.searched, 1);
        assert_eq!(result.truncated, limit == 1);
        assert!(result.errors.is_empty());
    }
}

#[tokio::test]
async fn date_search_excludes_binary_prefix_before_limit() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("day-binary");
    execute(
        &path,
        "CREATE TABLE t(id INTEGER PRIMARY KEY, ts DATETIME);
        INSERT INTO t(ts) VALUES (x'323032342d30312d303100ff'),
        (x'323032342d30312d3031'), ('2024-01-01T08:00:00');",
    )
    .await;
    let (source, schema) = open(&path, "c").await;
    let result = search(&[(&source, &schema)], "2024-01-01", Some(1))
        .await
        .unwrap();
    assert!(result.errors.is_empty());
    assert_eq!(result.hits.len(), 1);
    assert_eq!(result.hits[0].row.row["id"], 3);
    assert!(!result.truncated);
    assert_eq!(result.searched, 1);

    execute(&path, "DELETE FROM t WHERE id = 3").await;
    let result = search(&[(&source, &schema)], "2024-01-01", Some(1))
        .await
        .unwrap();
    assert!(result.hits.is_empty());
    assert!(!result.truncated);
    assert!(result.errors.is_empty());
}

#[tokio::test]
async fn date_search_binary_row_with_invalid_sibling() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("day-binary-sibling");
    execute(&path, "CREATE TABLE t(id INTEGER PRIMARY KEY, created_at TEXT, other TEXT);
        INSERT INTO t(created_at,other) VALUES (x'323032342d30312d303100ff',CAST(x'ff' AS TEXT)), ('2024-01-01T08:00:00','ok');").await;
    let (source, schema) = open(&path, "c").await;
    let result = search(&[(&source, &schema)], "2024-01-01", Some(1))
        .await
        .unwrap();
    assert!(result.errors.is_empty(), "{:?}", result.errors);
    assert_eq!(result.hits.len(), 1);
    assert_eq!(result.hits[0].row.row["id"], 2);
}
