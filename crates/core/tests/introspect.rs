use rowtrail_core::{
    infer::infer_schema,
    schema::RawTable,
    source::{DatabaseErrorKind, Source, SourceError},
};
use sqlx::{ConnectOptions, Connection, Executor, sqlite::SqliteConnectOptions};
use std::{fs, path::Path, process::Command};
use tempfile::tempdir;

async fn try_read(path: &Path) -> Result<Vec<RawTable>, SourceError> {
    let spec = format!("sqlite://{}", path.display()).parse().unwrap();
    Source::connect(&spec).await.unwrap().introspect().await
}

async fn read(path: &Path) -> Vec<RawTable> {
    try_read(path).await.unwrap()
}

fn find<'a>(tables: &'a [RawTable], name: &str) -> &'a RawTable {
    tables.iter().find(|t| t.name == name).unwrap()
}

async fn fixture(path: &Path, sql: &'static str) {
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
async fn unavailable_virtual_table_preserves_later_tables_and_their_statistics() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("virtual.db");
    fixture(
        &path,
        "CREATE TABLE users (id INTEGER PRIMARY KEY);
        INSERT INTO users VALUES (1);
        ANALYZE;
        PRAGMA writable_schema = ON;
        INSERT INTO sqlite_schema VALUES ('table', 'embeddings', 'embeddings', 0,
            'CREATE VIRTUAL TABLE embeddings USING vec0(vector float[4])');",
    )
    .await;
    let tables = read(&path).await;
    assert_eq!(tables.len(), 1);
    let users = find(&tables, "users");
    assert_eq!(users.primary_key, ["id"]);
    assert_eq!(users.row_estimate, Some(1));
}

#[tokio::test]
async fn missing_rtree_node_table_fails_introspection() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("missing-node.db");
    fixture(
        &path,
        "CREATE VIRTUAL TABLE boxes USING rtree(id, lo, hi); DROP TABLE boxes_node;",
    )
    .await;
    assert_eq!(
        try_read(&path).await.unwrap_err(),
        SourceError::Query(DatabaseErrorKind::MissingTable)
    );
}

#[tokio::test]
async fn unreadable_ordinary_table_metadata_fails_introspection() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("invalid-index.db");
    fixture(
        &path,
        "CREATE TABLE users (id INT);
        CREATE INDEX ix ON users(id);
        PRAGMA writable_schema = ON;
        UPDATE sqlite_schema SET name = CAST(x'ff' AS TEXT),
            sql = 'CREATE INDEX ' || CAST(x'ff' AS TEXT) || ' ON users(id)' WHERE name = 'ix';",
    )
    .await;
    assert_eq!(
        try_read(&path).await.unwrap_err(),
        SourceError::Query(DatabaseErrorKind::Other)
    );
}

#[tokio::test]
async fn latin1_default_preserves_ordinary_table_metadata() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("latin1.db");
    fixture(&path, "CREATE TABLE users (id INTEGER PRIMARY KEY, label TEXT DEFAULT 'placeholder');
        PRAGMA writable_schema = ON;
        UPDATE sqlite_schema SET sql = replace(sql, 'placeholder', CAST(x'e9' AS TEXT)) WHERE name = 'users';").await;
    let tables = read(&path).await;
    let users = find(&tables, "users");
    assert_eq!(users.primary_key, ["id"]);
    assert_eq!(users.columns[1].name, "label");
}

#[tokio::test]
async fn virtual_table_with_invalid_column_name_is_omitted() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("virtual-column.db");
    fixture(&path, "CREATE VIRTUAL TABLE boxes USING rtree(id, low, high);
        PRAGMA writable_schema = ON;
        UPDATE sqlite_schema SET sql = replace(sql, 'low', CAST(x'ff' AS TEXT)) WHERE name = 'boxes';").await;
    let tables = read(&path).await;
    assert!(tables.iter().all(|table| table.name != "boxes"));
    find(&tables, "boxes_node");
}

#[tokio::test]
async fn latin1_identifiers_and_declared_types_preserve_the_readable_schema() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("catalog.db");
    fixture(
        &path,
        "CREATE TABLE cafX (id INTEGER PRIMARY KEY);
        CREATE TABLE parent (id INTEGER, colX INT, PRIMARY KEY (id, colX));
        CREATE TABLE typed (id INTEGER PRIMARY KEY, label typX);
        CREATE TABLE stX (id INTEGER PRIMARY KEY, v ANY) STRICT;
        CREATE TABLE child (a INT REFERENCES cafX, b INT REFERENCES typed, c INT REFERENCES parent,
            FOREIGN KEY (a, b) REFERENCES parent(id, colX));
        INSERT INTO parent VALUES (1, 2);
        INSERT INTO cafX VALUES (1);
        ANALYZE;
        PRAGMA writable_schema = ON;
        UPDATE sqlite_schema SET name = replace(name, 'X', CAST(x'e9' AS TEXT)),
            tbl_name = replace(tbl_name, 'X', CAST(x'e9' AS TEXT)),
            sql = replace(sql, 'X', CAST(x'e9' AS TEXT));
        UPDATE sqlite_stat1 SET tbl = replace(tbl, 'X', CAST(x'e9' AS TEXT));",
    )
    .await;
    let tables = read(&path).await;
    assert_eq!(
        tables.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(),
        ["child", "typed"]
    );
    let typed = find(&tables, "typed");
    assert_eq!(typed.columns[1].name, "label");
    assert_eq!(typed.columns[1].sql_type, "typ\u{fffd}");
    assert!(!typed.columns[1].mixed_integer_text_storage);
    let keys = &find(&tables, "child").foreign_keys;
    assert_eq!(keys.len(), 1);
    assert_eq!(keys[0].columns, ["b"]);
    assert_eq!(keys[0].target_table, "typed");
    assert_eq!(keys[0].target_columns, ["id"]);
}

#[tokio::test]
async fn malformed_statistics_do_not_hide_valid_estimates() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("stats.db");
    fixture(
        &path,
        "CREATE TABLE users (id INT);
        ANALYZE;
        INSERT INTO sqlite_stat1 VALUES ('users', NULL, '7'), (NULL, NULL, '2'), ('users', x'01', '3');",
    ).await;
    assert_eq!(find(&read(&path).await, "users").row_estimate, Some(7));
}

#[tokio::test]
async fn catalog_preserves_composite_keys_nullability_and_full_index_statistics() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("fixture.db");
    let mut conn = SqliteConnectOptions::new()
        .filename(&path)
        .create_if_missing(true)
        .connect()
        .await
        .unwrap();
    for stmt in [
        "CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, name TEXT GENERATED ALWAYS AS (email) VIRTUAL)",
        "CREATE TABLE products (id INTEGER PRIMARY KEY DESC, title TEXT)",
        "CREATE TABLE orders (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES USERS(ID))",
        "CREATE TABLE order_items (line INTEGER, order_id INTEGER REFERENCES orders, product_id INTEGER, PRIMARY KEY(order_id,line)) WITHOUT ROWID",
        "CREATE TABLE notes (order_ref INTEGER, line_ref INTEGER, FOREIGN KEY(order_ref, line_ref) REFERENCES ORDER_ITEMS)",
        "CREATE UNIQUE INDEX users_partial ON users(name) WHERE id = 1",
        "CREATE UNIQUE INDEX users_expression ON users(lower(email))",
        "CREATE VIEW order_view AS SELECT id FROM orders",
        "INSERT INTO users(email) VALUES ('a'), ('b'), ('c')",
        "INSERT INTO orders VALUES (1,1)",
        "INSERT INTO order_items VALUES (1,1,1),(2,1,1)",
        "INSERT INTO notes VALUES (1,1)",
    ] {
        conn.execute(stmt).await.unwrap();
    }
    let unanalyzed = read(&path).await;
    assert!(unanalyzed.iter().all(|t| t.row_estimate.is_none()));
    conn.execute("ANALYZE").await.unwrap();
    conn.close().await.unwrap();
    let tables = read(&path).await;
    assert_eq!(tables.len(), 5);
    let users = find(&tables, "users");
    assert_eq!(users.unique_constraints, [vec!["email"]]);
    assert_eq!(users.row_estimate, Some(3));
    assert_eq!(
        users
            .columns
            .iter()
            .map(|c| (c.name.as_str(), c.sql_type.as_str(), c.nullable))
            .collect::<Vec<_>>(),
        [
            ("id", "INTEGER", false),
            ("email", "TEXT", false),
            ("name", "TEXT", true)
        ]
    );
    assert!(find(&tables, "products").columns[0].nullable);
    let lines = find(&tables, "order_items");
    assert_eq!(lines.row_estimate, Some(2));
    assert_eq!(lines.primary_key, ["order_id", "line"]);
    assert!(lines.columns[..2].iter().all(|c| !c.nullable));
    let notes = find(&tables, "notes");
    assert_eq!(notes.row_estimate, Some(1));
    assert!(notes.primary_key.is_empty());
    assert_eq!(notes.foreign_keys[0].columns, ["order_ref", "line_ref"]);
    assert_eq!(notes.foreign_keys[0].target_columns, ["order_id", "line"]);
    let schema = infer_schema("c1", &tables);
    assert_eq!(schema.relations.len(), 4);
    for id in [
        "c1:fk:orders.user_id->users.id",
        "c1:fk:order_items.order_id->orders.id",
        "c1:fk:notes.order_ref,line_ref->order_items.order_id,line",
        "c1:inferred:order_items.product_id->products.id",
    ] {
        assert!(schema.relations.iter().any(|r| r.id == id), "{id}");
    }
}

#[tokio::test]
async fn catalog_pages_include_columns_past_the_query_limit() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("wide.db");
    let mut conn = SqliteConnectOptions::new()
        .filename(&path)
        .create_if_missing(true)
        .connect()
        .await
        .unwrap();
    let cols = (0..2000)
        .map(|i| format!("c{i} INT"))
        .collect::<Vec<_>>()
        .join(", ");
    conn.execute(sqlx::AssertSqlSafe(format!("CREATE TABLE wide ({cols})")))
        .await
        .unwrap();
    conn.close().await.unwrap();
    let tables = read(&path).await;
    assert_eq!(tables[0].columns.len(), 2000);
    assert_eq!(tables[0].columns[1999].name, "c1999");
}

#[tokio::test]
async fn sample_database_matches_relation_ground_truth_and_preserves_every_byte() {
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
    let before = fs::read(&path).unwrap();
    let schema = infer_schema("c1", &read(&path).await);
    assert_eq!(fs::read(&path).unwrap(), before);
    assert_eq!(schema.entities.len(), 16);
    let mut ids: Vec<_> = schema.relations.iter().map(|r| r.id.as_str()).collect();
    ids.sort_unstable();
    assert_eq!(
        ids,
        [
            "c1:fk:categories.parent_id->categories.id",
            "c1:fk:order_items.order_id->orders.id",
            "c1:fk:orders.shipping_address_id->addresses.id",
            "c1:fk:orders.user_id->users.id",
            "c1:fk:payments.order_id->orders.id",
            "c1:fk:product_categories.category_id->categories.id",
            "c1:fk:product_categories.product_id->products.id",
            "c1:fk:products.category_id->categories.id",
            "c1:fk:reviews.user_id->users.id",
            "c1:fk:stock.product_id->products.id",
            "c1:fk:support_tickets.user_id->users.id",
            "c1:fk:users.account_id->accounts.id",
            "c1:inferred:addresses.user_id->users.id",
            "c1:inferred:order_items.product_id->products.id",
            "c1:inferred:order_status_history.order_id->orders.id",
            "c1:inferred:products.supplierId->suppliers.id",
            "c1:inferred:reviews.ProductID->products.id",
            "c1:inferred:shipments.order_id->orders.id",
            "c1:inferred:stock.warehouse_id->warehouse.id",
            "c1:inferred:support_tickets.account_id->accounts.id",
            "c1:inferred:support_tickets.order_id->orders.id"
        ]
    );
}
