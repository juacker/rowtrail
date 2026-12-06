use super::*;
use std::cell::Cell;

#[tokio::test]
async fn counts_at_most_pool_size_relations_concurrently() {
    use sqlx::{ConnectOptions, Executor, sqlite::SqliteConnectOptions};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("batches");
    let mut conn = SqliteConnectOptions::new()
        .filename(&path)
        .create_if_missing(true)
        .connect()
        .await
        .unwrap();
    conn.execute(
        "CREATE TABLE parent (id INTEGER PRIMARY KEY); INSERT INTO parent VALUES (1);
         CREATE TABLE a (p INTEGER REFERENCES parent(id)); CREATE TABLE b (p INTEGER REFERENCES parent(id));
         CREATE TABLE c (p INTEGER REFERENCES parent(id)); CREATE TABLE d (p INTEGER REFERENCES parent(id));
         CREATE TABLE e (p INTEGER REFERENCES parent(id)); INSERT INTO e VALUES (1);",
    )
    .await
    .unwrap();
    let source = Source::connect(&format!("sqlite://{}", path.display()).parse().unwrap())
        .await
        .unwrap();
    let schema = crate::infer::infer_schema("c", &source.introspect().await.unwrap());
    let active = Cell::new(0);
    let peak = Cell::new(0);
    let key = serde_json::json!({"id": 1}).as_object().unwrap().clone();
    let groups = neighbors_with(&source, &schema, "c:main.parent", &key, async |query| {
        active.set(active.get() + 1);
        peak.set(peak.get().max(active.get()));
        tokio::task::yield_now().await;
        let rows = source.execute(query).await;
        active.set(active.get() - 1);
        rows
    })
    .await
    .unwrap()
    .unwrap()
    .groups;
    let counts: Vec<_> = groups.iter().map(|g| g.count).collect();
    assert_eq!(counts, [0, 0, 0, 0, 1]);
    assert_eq!(peak.get(), POOL_SIZE as usize);
}

// Update the child's reference, under foreign key enforcement, after the row was found and before
// the first read of its relations.
#[tokio::test]
async fn outgoing_reads_never_mix_two_versions_of_the_row() {
    use sqlx::{ConnectOptions, Connection, Executor, sqlite::SqliteConnectOptions};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("versions");
    let options = SqliteConnectOptions::new()
        .filename(&path)
        .create_if_missing(true)
        .foreign_keys(true);
    let mut conn = options.connect().await.unwrap();
    conn.execute(
        "CREATE TABLE parent (id INTEGER PRIMARY KEY, a TEXT COLLATE NOCASE, b TEXT, UNIQUE (a, b));
         INSERT INTO parent VALUES (1, CAST(x'ff61' AS TEXT), '1'), (2, CAST(x'ff62' AS TEXT), '2'),
           (3, CAST(x'ff62' AS TEXT), '1'), (4, CAST(x'ff62' AS TEXT), '1.0');
         CREATE TABLE typed (id INTEGER PRIMARY KEY, a TEXT, b INTEGER,
           FOREIGN KEY (a, b) REFERENCES parent(a, b));
         CREATE TABLE untyped (id INTEGER PRIMARY KEY, a TEXT, b,
           FOREIGN KEY (a, b) REFERENCES parent(a, b));",
    )
    .await
    .unwrap();
    let source = Source::connect(&format!("sqlite://{}", path.display()).parse().unwrap())
        .await
        .unwrap();
    let schema = crate::infer::infer_schema("c", &source.introspect().await.unwrap());
    let key = serde_json::json!({"id": 1}).as_object().unwrap().clone();
    // Parent 3 holds the new text component with the old number: the child never referenced it.
    for (table, update, expected) in [
        (
            "typed",
            "UPDATE typed SET a = CAST(x'ff62' AS TEXT), b = 2",
            vec![],
        ),
        (
            "typed",
            "UPDATE typed SET a = CAST(x'ff62' AS TEXT)",
            vec![3],
        ),
        (
            "untyped",
            "UPDATE untyped SET a = CAST(x'ff62' AS TEXT), b = 1.0",
            vec![],
        ),
    ] {
        let reset = format!(
            "DELETE FROM {table}; INSERT INTO {table} VALUES (1, CAST(x'ff61' AS TEXT), 1)"
        );
        let entity = format!("c:main.{table}");
        let relation = &schema
            .relations
            .iter()
            .find(|r| r.from.entity == entity)
            .unwrap()
            .id;
        let updated = Cell::new(false);
        let read = async |query: &ReadQuery| {
            if !updated.replace(true) {
                let mut writer = options.connect().await.unwrap();
                writer.execute(update).await.unwrap();
                let violations = writer.fetch_all("PRAGMA foreign_key_check").await.unwrap();
                assert!(violations.is_empty());
                writer.close().await.unwrap();
            }
            source.execute(query).await
        };
        sqlx::raw_sql(sqlx::AssertSqlSafe(reset.clone()))
            .execute(&mut conn)
            .await
            .unwrap();
        let groups = neighbors_with(&source, &schema, &entity, &key, &read)
            .await
            .unwrap()
            .unwrap()
            .groups;
        let count = groups
            .iter()
            .find(|g| g.relation == *relation && g.direction == Direction::Outgoing)
            .unwrap()
            .count;
        assert_eq!(count, expected.len() as i64, "{update}: neighbors");
        sqlx::raw_sql(sqlx::AssertSqlSafe(reset))
            .execute(&mut conn)
            .await
            .unwrap();
        updated.set(false);
        let page = related_with(
            &source,
            &schema,
            (&entity, &key),
            (relation, Direction::Outgoing),
            Page::default(),
            &read,
        )
        .await
        .unwrap()
        .unwrap();
        let ids: Vec<_> = page
            .rows
            .iter()
            .map(|r| r.key.as_ref().unwrap()["id"].as_i64().unwrap())
            .collect();
        assert_eq!(
            (page.total, ids),
            (expected.len() as i64, expected),
            "{update}: related"
        );
    }
}
