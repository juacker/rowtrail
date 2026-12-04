use super::{Engine, Row, SourceError};
use crate::{
    query::{ReadQuery, Value},
    readonly::assert_select,
};
use sqlx::{
    AssertSqlSafe, Column, ConnectOptions, Row as _, SqlitePool, TypeInfo, ValueRef,
    sqlite::{SqliteConnectOptions, SqlitePoolOptions, SqliteRow},
};
use std::{
    path::Path,
    time::{Duration, Instant},
};

pub(super) struct Session {
    pool: SqlitePool,
    timeout: Duration,
}
impl Session {
    pub(super) async fn open(path: &Path, timeout: Duration) -> Result<Self, SourceError> {
        // An absolute path also prevents SQLite interpreting a filename as a file: URI.
        let path = path.canonicalize().map_err(|_| SourceError::Connect)?;
        let options = SqliteConnectOptions::new()
            .filename(path)
            .read_only(true)
            .pragma("query_only", "ON")
            .pragma("trusted_schema", "OFF")
            .busy_timeout(Duration::ZERO)
            .disable_statement_logging();
        let pool = SqlitePoolOptions::new()
            .max_connections(3)
            .connect_with(options)
            .await
            .map_err(|_| SourceError::Connect)?;
        Ok(Self { pool, timeout })
    }
    pub(super) async fn execute(&self, query: &ReadQuery) -> Result<Vec<Row>, SourceError> {
        let (sql, values) = query.render(Engine::Sqlite);
        let start = Instant::now();
        tokio::time::timeout(self.timeout, async {
            let mut connection = self.pool.acquire().await.map_err(|_| SourceError::Query)?;
            let timeout = self.timeout;
            connection
                .lock_handle()
                .await
                .map_err(|_| SourceError::Query)?
                .set_progress_handler(1000, move || start.elapsed() < timeout);
            assert_select(&sql, Engine::Sqlite)?;
            let mut statement = sqlx::query(AssertSqlSafe(sql));
            for v in values {
                statement = match v {
                    Value::Null => statement.bind(None::<i64>),
                    Value::Integer(i) => statement.bind(i),
                    Value::Float(x) => statement.bind(x),
                    Value::Text(s) => statement.bind(s),
                    Value::Bytes(b) => statement.bind(b),
                };
            }
            let rows = statement.fetch_all(&mut *connection).await.map_err(|_| {
                if start.elapsed() >= timeout {
                    SourceError::Timeout
                } else {
                    SourceError::Query
                }
            })?;
            rows.iter().map(decode).collect()
        })
        .await
        .map_err(|_| SourceError::Timeout)?
    }
}
fn decode(row: &SqliteRow) -> Result<Row, SourceError> {
    row.columns()
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let raw = row.try_get_raw(i).map_err(|_| SourceError::Query)?;
            let v = if raw.is_null() {
                Value::Null
            } else {
                match raw.type_info().name() {
                    "INTEGER" => Value::Integer(row.try_get(i).map_err(|_| SourceError::Query)?),
                    "REAL" => Value::Float(row.try_get(i).map_err(|_| SourceError::Query)?),
                    "TEXT" => Value::Text(row.try_get(i).map_err(|_| SourceError::Query)?),
                    "BLOB" => Value::Bytes(row.try_get(i).map_err(|_| SourceError::Query)?),
                    _ => return Err(SourceError::Query),
                }
            };
            Ok((c.name().into(), v))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        query::{Direction, Predicate},
        source::DEFAULT_TIMEOUT,
    };
    use sqlx::{Connection, Executor, SqliteConnection};
    use std::{fs, path::PathBuf};
    use tempfile::{TempDir, tempdir};
    async fn fixture() -> (TempDir, PathBuf, SqliteConnection) {
        let dir = tempdir().unwrap();
        let path = dir.path().join("fixture.db");
        let mut writer = SqliteConnectOptions::new()
            .filename(&path)
            .create_if_missing(true)
            .connect()
            .await
            .unwrap();
        writer
            .execute("CREATE TABLE t (id INTEGER, name TEXT, mixed, b BLOB, nullable INTEGER)")
            .await
            .unwrap();
        writer.execute("INSERT INTO t VALUES (1,'A!%_b',2.5,x'ff',NULL),(2,'axy',5,x'00',1),(3,'a!%_c','mixed',NULL,NULL)").await.unwrap();
        (dir, path, writer)
    }
    #[tokio::test]
    async fn every_session_refuses_writes_and_preserves_file() {
        let (dir, path, writer) = fixture().await;
        writer.close().await.unwrap();
        let before = fs::read(&path).unwrap();
        let session = Session::open(&path, DEFAULT_TIMEOUT).await.unwrap();
        let mut held = Vec::new();
        for _ in 0..3 {
            let mut conn = session.pool.acquire().await.unwrap();
            assert_eq!(
                sqlx::query_scalar::<_, i64>("PRAGMA query_only")
                    .fetch_one(&mut *conn)
                    .await
                    .unwrap(),
                1
            );
            for write in [
                "INSERT INTO t (id) VALUES (9)",
                "UPDATE t SET id=9",
                "DELETE FROM t",
                "CREATE TABLE bad (x)",
                "DROP TABLE t",
                "CREATE TEMP TABLE bad (x)",
            ] {
                assert!(conn.execute(write).await.is_err(), "{write}");
            }
            let attachment = dir.path().join("attachment.db");
            if sqlx::query("ATTACH DATABASE ? AS extra")
                .bind(attachment.to_str().unwrap())
                .execute(&mut *conn)
                .await
                .is_ok()
            {
                assert!(conn.execute("CREATE TABLE extra.bad (x)").await.is_err());
            }
            assert!(!attachment.exists());
            conn.execute("PRAGMA query_only=OFF").await.unwrap();
            assert!(conn.execute("INSERT INTO t (id) VALUES (9)").await.is_err());
            held.push(conn);
        }
        drop(held);
        session.pool.close().await;
        assert_eq!(fs::read(path).unwrap(), before);
        let missing = dir.path().join("missing.db");
        assert!(Session::open(&missing, DEFAULT_TIMEOUT).await.is_err());
        assert!(!missing.exists());
    }
    #[tokio::test]
    async fn storage_classes_predicates_and_page_bounds() {
        let (_dir, path, writer) = fixture().await;
        writer.close().await.unwrap();
        let s = Session::open(&path, DEFAULT_TIMEOUT).await.unwrap();
        let q = ReadQuery::rows("main", "t", vec![], 1)
            .filter(Predicate::Prefix("name".into(), "a!%_".into()))
            .order_by("id", Direction::Asc);
        let rows = s.execute(&q).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0].iter().map(|(_, v)| v.clone()).collect::<Vec<_>>(),
            [
                Value::Integer(1),
                Value::Text("A!%_b".into()),
                Value::Float(2.5),
                Value::Bytes(vec![255]),
                Value::Null
            ]
        );
        assert_eq!(
            s.execute(&q.offset(1)).await.unwrap()[0][0].1,
            Value::Integer(3)
        );
        let count = ReadQuery::count("main", "t")
            .filter(Predicate::Equal("id".into(), Value::Integer(2)))
            .filter(Predicate::Equal("name".into(), Value::Text("other".into())));
        assert_eq!(
            s.execute(&count).await.unwrap(),
            vec![vec![("COUNT(*)".into(), Value::Integer(0))]]
        );
        assert!(
            s.execute(&ReadQuery::rows("main", "t", vec![], 0))
                .await
                .unwrap()
                .is_empty()
        );
    }
    #[tokio::test]
    async fn public_execution_enforces_the_guard_and_hard_cap() {
        let (_dir, path, mut writer) = fixture().await;
        writer.execute("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1010) INSERT INTO t (id) SELECT i FROM n").await.unwrap();
        writer.close().await.unwrap();
        let spec = format!("sqlite://{}", path.display()).parse().unwrap();
        let source = crate::source::Source::connect(&spec).await.unwrap();
        assert_eq!(
            source
                .execute(&ReadQuery::rows("main", "t", vec![], u32::MAX))
                .await
                .unwrap()
                .len(),
            crate::query::MAX_ROWS as usize
        );
        assert!(matches!(
            source.execute(&ReadQuery::count("main", "a\0b")).await,
            Err(SourceError::Guard(_))
        ));
    }
    #[tokio::test]
    async fn deadline_releases_the_same_sqlite_worker() {
        let (_dir, path, mut writer) = fixture().await;
        writer.execute("CREATE VIEW slow AS WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM seq WHERE x<1000000000) SELECT x FROM seq").await.unwrap();
        writer.close().await.unwrap();
        let s = Session::open(&path, Duration::from_millis(100))
            .await
            .unwrap();
        let _held1 = s.pool.acquire().await.unwrap();
        let _held2 = s.pool.acquire().await.unwrap();
        let start = Instant::now();
        assert_eq!(
            s.execute(&ReadQuery::count("main", "slow")).await,
            Err(SourceError::Timeout)
        );
        assert!(start.elapsed() < Duration::from_secs(2));
        assert_eq!(
            s.execute(&ReadQuery::count("main", "t")).await.unwrap()[0][0].1,
            Value::Integer(3)
        );
    }
    #[tokio::test]
    async fn wal_reads_committed_frames_then_checkpointed_database() {
        let (dir, path, mut writer) = fixture().await;
        writer.execute("PRAGMA journal_mode=WAL").await.unwrap();
        writer
            .execute("INSERT INTO t (id) VALUES (4)")
            .await
            .unwrap();
        let count = ReadQuery::count("main", "t");
        let before = fs::read(&path).unwrap();
        assert!(
            dir.path().join("fixture.db-wal").exists()
                && dir.path().join("fixture.db-shm").exists()
        );
        let s = Session::open(&path, DEFAULT_TIMEOUT).await.unwrap();
        assert_eq!(s.execute(&count).await.unwrap()[0][0].1, Value::Integer(4));
        s.pool.close().await;
        assert_eq!(fs::read(&path).unwrap(), before);
        writer.close().await.unwrap();
        assert!(
            !dir.path().join("fixture.db-wal").exists()
                && !dir.path().join("fixture.db-shm").exists()
        );
        let before = fs::read(&path).unwrap();
        let s = Session::open(&path, DEFAULT_TIMEOUT).await.unwrap();
        assert_eq!(s.execute(&count).await.unwrap()[0][0].1, Value::Integer(4));
        s.pool.close().await;
        assert_eq!(fs::read(&path).unwrap(), before);
    }
}
