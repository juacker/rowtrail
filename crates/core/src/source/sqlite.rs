mod catalog;

use super::{DatabaseErrorKind, Engine, Row, SourceError};
use crate::{
    query::{ReadQuery, Value},
    readonly::assert_select,
};
use sqlx::{
    AssertSqlSafe, Column, ConnectOptions, Row as _, SqliteConnection, SqlitePool, TypeInfo,
    ValueRef,
    sqlite::{SqliteConnectOptions, SqlitePoolOptions, SqliteRow},
};
use std::{
    path::Path,
    time::{Duration, Instant},
};

const MAX_BUSY_WAIT: Duration = Duration::from_millis(250);

pub(super) struct Session {
    pool: SqlitePool,
    timeout: Duration,
    schema_timeout: Duration,
}
impl Session {
    pub(super) async fn open(path: &Path, timeout: Duration) -> Result<Self, SourceError> {
        Self::open_pool(path, timeout, super::POOL_SIZE).await
    }

    async fn open_pool(
        path: &Path,
        timeout: Duration,
        connections: u32,
    ) -> Result<Self, SourceError> {
        // An absolute path also prevents SQLite interpreting a filename as a file: URI.
        let path = path.canonicalize().map_err(|err| {
            SourceError::Connect(match err.kind() {
                std::io::ErrorKind::NotFound => DatabaseErrorKind::MissingFile,
                std::io::ErrorKind::PermissionDenied => DatabaseErrorKind::CannotOpen,
                _ => DatabaseErrorKind::Other,
            })
        })?;
        let options = SqliteConnectOptions::new()
            .filename(path)
            .read_only(true)
            .pragma("query_only", "ON")
            .pragma("trusted_schema", "OFF")
            .busy_timeout(timeout.min(MAX_BUSY_WAIT))
            .disable_statement_logging();
        let pool = SqlitePoolOptions::new()
            .max_connections(connections)
            .after_connect(|conn, _| Box::pin(disable_attachments(conn)))
            // PoolConnection drops run this hook before the worker can be borrowed again.
            .after_release(|conn, _| {
                Box::pin(async move {
                    conn.lock_handle().await?.remove_progress_handler();
                    Ok(true)
                })
            })
            .connect_with(options)
            .await
            .map_err(|err| SourceError::Connect(database_error_kind(&err)))?;
        Ok(Self {
            pool,
            timeout,
            schema_timeout: Duration::from_secs(30),
        })
    }
    pub(super) async fn execute(&self, query: &ReadQuery) -> Result<Vec<Row>, SourceError> {
        let query = CheckedRead::rows(query)?;
        let start = Instant::now();
        tokio::time::timeout(self.timeout, async {
            let mut connection = self.pool.acquire().await.map_err(query_error)?;
            set_busy_timeout(
                &mut connection,
                self.timeout.saturating_sub(start.elapsed()),
            )
            .await?;
            query.fetch(&mut connection, start, self.timeout).await
        })
        .await
        .map_err(|_| SourceError::Timeout)?
    }
}

async fn set_busy_timeout(
    connection: &mut SqliteConnection,
    wait: Duration,
) -> Result<(), SourceError> {
    let pragma = format!(
        "PRAGMA busy_timeout = {}",
        wait.min(MAX_BUSY_WAIT).as_millis()
    );
    sqlx::query(AssertSqlSafe(pragma))
        .persistent(false)
        .execute(connection)
        .await
        .map_err(query_error)?;
    Ok(())
}

struct CheckedRead {
    sql: String,
    values: Vec<Value>,
}
impl CheckedRead {
    fn rows(query: &ReadQuery) -> Result<Self, SourceError> {
        let (sql, values) = query.render(Engine::Sqlite);
        assert_select(&sql, Engine::Sqlite)?;
        if values.iter().any(|v| matches!(v, Value::NonUtf8Text(_))) {
            return Err(SourceError::Query(DatabaseErrorKind::Other));
        }
        Ok(Self { sql, values })
    }

    fn catalog(
        page: crate::query::sqlite_catalog::CatalogPage,
        name: &str,
        offset: u32,
    ) -> Result<Self, SourceError> {
        let sql = page.sql();
        assert_select(sql, Engine::Sqlite)?;
        Ok(Self {
            sql: sql.into(),
            values: vec![
                Value::Text(name.into()),
                Value::Integer(crate::query::MAX_ROWS.into()),
                Value::Integer(offset.into()),
            ],
        })
    }

    async fn fetch(
        self,
        connection: &mut SqliteConnection,
        start: Instant,
        timeout: Duration,
    ) -> Result<Vec<Row>, SourceError> {
        let rows = self.fetch_raw(connection, start, timeout).await?;
        rows.iter().map(decode).collect()
    }

    async fn fetch_raw(
        self,
        connection: &mut SqliteConnection,
        start: Instant,
        timeout: Duration,
    ) -> Result<Vec<SqliteRow>, SourceError> {
        fetch_interruptible(self.statement(), connection, start, timeout).await
    }

    fn statement(self) -> Statement {
        let mut statement = sqlx::query(AssertSqlSafe(self.sql));
        for v in self.values {
            statement = match v {
                Value::Null => statement.bind(None::<i64>),
                Value::Integer(i) => statement.bind(i),
                Value::Float(x) => statement.bind(x),
                Value::Text(s) => statement.bind(s),
                // Non-UTF-8 text is rejected when the read is checked.
                Value::Bytes(b) | Value::NonUtf8Text(b) => statement.bind(b),
            };
        }
        statement
    }
}

type Statement = sqlx::query::Query<'static, sqlx::Sqlite, sqlx::sqlite::SqliteArguments>;

/// SQLite calls the progress handler roughly every 1,000 virtual-machine instructions, and can
/// call it while preparing a statement that loads the schema. The statement fails at the first
/// call after the budget is spent. Work between calls runs on, so the worker can outlast the
/// budget; callers bound their own wait with a timer. A failure after the budget is a timeout.
async fn fetch_interruptible(
    statement: Statement,
    connection: &mut SqliteConnection,
    start: Instant,
    timeout: Duration,
) -> Result<Vec<SqliteRow>, SourceError> {
    let mut handle = connection.lock_handle().await.map_err(query_error)?;
    #[cfg(test)]
    let trace = tests::Trace::of(&mut handle);
    handle.set_progress_handler(1000, move || {
        let proceed = start.elapsed() < timeout;
        #[cfg(test)]
        if !proceed && let Some(trace) = trace {
            trace.record(tests::Trace::STOP_REQUESTED);
        }
        proceed
    });
    drop(handle);
    statement.fetch_all(connection).await.map_err(|err| {
        if start.elapsed() >= timeout {
            SourceError::Timeout
        } else {
            query_error(err)
        }
    })
}

#[expect(unsafe_code)]
async fn disable_attachments(conn: &mut sqlx::SqliteConnection) -> Result<(), sqlx::Error> {
    let mut handle = conn.lock_handle().await?;
    // SAFETY: the live guard owns exclusive access to this connection throughout the call.
    unsafe {
        libsqlite3_sys::sqlite3_limit(
            handle.as_raw_handle().as_ptr(),
            libsqlite3_sys::SQLITE_LIMIT_ATTACHED,
            0,
        );
    }
    Ok(())
}

fn database_error_kind(error: &sqlx::Error) -> DatabaseErrorKind {
    let Some(database) = error.as_database_error() else {
        return DatabaseErrorKind::Other;
    };
    let code = database.code().and_then(|code| code.parse::<i32>().ok());
    // SQLITE_READONLY_DIRECTORY: a missing WAL side file cannot be created next to the database.
    if code == Some(1544) {
        return DatabaseErrorKind::CannotOpen;
    }
    match code.map(|code| code & 0xff) {
        Some(5 | 6) => DatabaseErrorKind::Busy,
        Some(14) => DatabaseErrorKind::CannotOpen,
        Some(1) if database.message().starts_with("no such table: ") => {
            DatabaseErrorKind::MissingTable
        }
        Some(1) if database.message().starts_with("no such column: ") => {
            DatabaseErrorKind::MissingColumn
        }
        _ => DatabaseErrorKind::Other,
    }
}

fn query_error(error: sqlx::Error) -> SourceError {
    SourceError::Query(database_error_kind(&error))
}

fn decode(row: &SqliteRow) -> Result<Row, SourceError> {
    row.columns()
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let raw = row.try_get_raw(i).map_err(query_error)?;
            let v = if raw.is_null() {
                Value::Null
            } else {
                match raw.type_info().name() {
                    "INTEGER" => Value::Integer(row.try_get(i).map_err(query_error)?),
                    "REAL" => Value::Float(row.try_get(i).map_err(query_error)?),
                    "TEXT" => match String::from_utf8(row.try_get(i).map_err(query_error)?) {
                        Ok(text) => Value::Text(text),
                        Err(invalid) => Value::NonUtf8Text(invalid.into_bytes()),
                    },
                    "BLOB" => Value::Bytes(row.try_get(i).map_err(query_error)?),
                    _ => return Err(SourceError::Query(DatabaseErrorKind::Other)),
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
    use std::{ffi::CStr, fs, path::PathBuf};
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
            assert_eq!(
                sqlx::query_scalar::<_, i64>("PRAGMA trusted_schema")
                    .fetch_one(&mut *conn)
                    .await
                    .unwrap(),
                0
            );
            assert_eq!(
                sqlx::query_scalar::<_, i64>("PRAGMA busy_timeout")
                    .fetch_one(&mut *conn)
                    .await
                    .unwrap(),
                250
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
            let refusal = sqlx::query("ATTACH DATABASE ? AS extra")
                .bind(attachment.to_str().unwrap())
                .execute(&mut *conn)
                .await
                .unwrap_err();
            assert_eq!(
                refusal.as_database_error().unwrap().message(),
                "too many attached databases - max 0"
            );
            assert!(!attachment.exists());
            let copy = dir.path().join("copy.db");
            let refusal = sqlx::query("VACUUM INTO ?")
                .bind(copy.to_str().unwrap())
                .execute(&mut *conn)
                .await
                .unwrap_err();
            assert_eq!(
                refusal.as_database_error().unwrap().message(),
                "too many attached databases - max 0"
            );
            assert!(!copy.exists());
            conn.execute("PRAGMA query_only=OFF").await.unwrap();
            assert!(conn.execute("INSERT INTO t (id) VALUES (9)").await.is_err());
            held.push(conn);
        }
        drop(held);
        session.pool.close().await;
        assert_eq!(fs::read(path).unwrap(), before);
        let missing = dir.path().join("missing.db");
        assert_eq!(
            Session::open(&missing, DEFAULT_TIMEOUT).await.err(),
            Some(SourceError::Connect(DatabaseErrorKind::MissingFile))
        );
        assert!(!missing.exists());
    }
    #[tokio::test]
    async fn storage_classes_predicates_and_page_bounds() {
        let (_dir, path, mut writer) = fixture().await;
        writer
            .execute("INSERT INTO t(id, name) VALUES (2,'a!%xb')")
            .await
            .unwrap();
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
    pub(super) async fn slow_view_fixture() -> (TempDir, PathBuf) {
        let (dir, path, mut writer) = fixture().await;
        writer.execute("CREATE VIEW slow AS WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM seq WHERE x<1000000000) SELECT x FROM seq").await.unwrap();
        writer.close().await.unwrap();
        (dir, path)
    }

    #[tokio::test]
    async fn deadline_releases_the_same_sqlite_worker() {
        let (_dir, path) = slow_view_fixture().await;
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
    #[expect(unsafe_code)]
    async fn delay_each_statement(conn: &mut SqliteConnection) {
        use std::ffi::{c_int, c_uint, c_void};

        extern "C" fn delay(_: c_uint, _: *mut c_void, _: *mut c_void, _: *mut c_void) -> c_int {
            std::thread::sleep(Duration::from_millis(10));
            0
        }

        let mut handle = conn.lock_handle().await.unwrap();
        // SAFETY: the guard holds the connection exclusively. The callback has no borrowed state.
        let rc = unsafe {
            libsqlite3_sys::sqlite3_trace_v2(
                handle.as_raw_handle().as_ptr(),
                libsqlite3_sys::SQLITE_TRACE_STMT,
                Some(delay),
                std::ptr::null_mut(),
            )
        };
        assert_eq!(rc, libsqlite3_sys::SQLITE_OK);
    }

    #[tokio::test]
    async fn schema_read_can_span_multiple_statement_budgets() {
        let (_dir, path, mut writer) = fixture().await;
        let mut tx = writer.begin().await.unwrap();
        // Each table needs column, index and foreign-key reads, each delayed by 10 ms.
        for n in 0..12 {
            sqlx::query(AssertSqlSafe(format!("CREATE TABLE t{n} (id INTEGER)")))
                .execute(&mut *tx)
                .await
                .unwrap();
        }
        tx.commit().await.unwrap();
        let statement = Duration::from_millis(250);
        let mut session = Session::open_pool(&path, statement, 1).await.unwrap();
        let mut conn = session.pool.acquire().await.unwrap();
        delay_each_statement(&mut conn).await;
        drop(conn);
        session.schema_timeout = Duration::from_secs(8);
        let start = Instant::now();
        let schema = session.introspect().await.unwrap();
        assert_eq!(schema.len(), 13);
        assert!(start.elapsed() > statement);

        session.schema_timeout = Duration::from_millis(50);
        assert!(matches!(
            session.introspect().await,
            Err(SourceError::Timeout)
        ));
        assert_eq!(
            session
                .execute(&ReadQuery::count("main", "t"))
                .await
                .unwrap()[0][0]
                .1,
            Value::Integer(3)
        );
    }

    #[tokio::test]
    async fn schema_deadline_includes_pool_acquisition() {
        let (_dir, path, _writer) = fixture().await;
        let mut session = Session::open_pool(&path, DEFAULT_TIMEOUT, 1).await.unwrap();
        session.schema_timeout = Duration::from_millis(50);
        let held = session.pool.acquire().await.unwrap();
        let result = tokio::time::timeout(Duration::from_secs(1), session.introspect())
            .await
            .expect("pool acquisition exceeded the watchdog");
        assert!(matches!(result, Err(SourceError::Timeout)), "{result:?}");
        drop(held);
        assert_eq!(
            session
                .execute(&ReadQuery::count("main", "t"))
                .await
                .unwrap()[0][0]
                .1,
            Value::Integer(3)
        );
    }

    /// Events on one connection: each statement that starts running, the authorization of
    /// `PRAGMA encoding` during its preparation, and each stop the progress handler requests.
    pub(super) struct Trace {
        encoding_delay: Duration,
        events: std::sync::Mutex<Vec<String>>,
    }
    impl Trace {
        const CLIENT_DATA: &CStr = c"rowtrail-test-trace";
        const ENCODING_AUTHORIZED: &str = "<authorized PRAGMA encoding>";
        pub(super) const STOP_REQUESTED: &str = "<progress handler requested stop>";

        /// The trace registered on this connection, if any.
        #[expect(unsafe_code)]
        pub(super) fn of(
            handle: &mut sqlx::sqlite::LockedSqliteHandle<'_>,
        ) -> Option<&'static Self> {
            // SAFETY: the guard holds the connection exclusively. Only `trace_statements` sets
            // this name, to a leaked Trace.
            let data = unsafe {
                libsqlite3_sys::sqlite3_get_clientdata(
                    handle.as_raw_handle().as_ptr(),
                    Self::CLIENT_DATA.as_ptr(),
                )
            };
            // SAFETY: as above, a non-null pointer is a leaked, never freed Trace.
            unsafe { data.cast::<Self>().as_ref() }
        }

        pub(super) fn record(&self, event: &str) {
            self.events
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .push(event.into());
        }

        fn started(&self, sql: &str) -> bool {
            self.events.lock().unwrap().iter().any(|s| s == sql)
        }

        fn events_since(&self, event: &str) -> Vec<String> {
            let events = self.events.lock().unwrap();
            let at = events.iter().position(|e| e == event).expect(event);
            events[at + 1..].to_vec()
        }
    }

    /// Registers a Trace on the connection, which also delays `PRAGMA encoding` when it starts.
    #[expect(unsafe_code)]
    async fn trace_statements(
        conn: &mut SqliteConnection,
        encoding_delay: Duration,
    ) -> &'static Trace {
        use libsqlite3_sys::{SQLITE_OK, SQLITE_PRAGMA};
        use std::ffi::{c_char, c_int, c_uint, c_void};

        extern "C" fn record(
            _: c_uint,
            context: *mut c_void,
            _: *mut c_void,
            sql: *mut c_void,
        ) -> c_int {
            // SAFETY: SQLITE_TRACE_STMT passes the statement's NUL-terminated SQL text, and the
            // context is the leaked Trace below.
            let (sql, trace) = unsafe {
                (
                    CStr::from_ptr(sql as *const c_char),
                    &*(context as *const Trace),
                )
            };
            trace.record(&sql.to_string_lossy());
            if sql.to_bytes() == b"PRAGMA encoding" {
                std::thread::sleep(trace.encoding_delay);
            }
            0
        }

        extern "C" fn authorize(
            context: *mut c_void,
            action: c_int,
            name: *const c_char,
            _: *const c_char,
            _: *const c_char,
            _: *const c_char,
        ) -> c_int {
            if action != SQLITE_PRAGMA {
                return SQLITE_OK;
            }
            // SAFETY: the context is the leaked Trace below. For SQLITE_PRAGMA the first argument
            // is the pragma's NUL-terminated name.
            let (trace, name) = unsafe { (&*(context as *const Trace), CStr::from_ptr(name)) };
            if name.to_bytes() == b"encoding" {
                trace.record(Trace::ENCODING_AUTHORIZED);
            }
            SQLITE_OK
        }

        let trace: &'static Trace = Box::leak(Box::new(Trace {
            encoding_delay,
            events: Default::default(),
        }));
        let context = std::ptr::from_ref(trace).cast_mut().cast();
        let mut handle = conn.lock_handle().await.unwrap();
        let db = handle.as_raw_handle().as_ptr();
        // SAFETY: the guard holds the connection exclusively. The context is leaked, so it outlives
        // the connection, and no destructor is registered for it.
        let rcs = unsafe {
            [
                libsqlite3_sys::sqlite3_trace_v2(
                    db,
                    libsqlite3_sys::SQLITE_TRACE_STMT,
                    Some(record),
                    context,
                ),
                libsqlite3_sys::sqlite3_set_authorizer(db, Some(authorize), context),
                libsqlite3_sys::sqlite3_set_clientdata(
                    db,
                    Trace::CLIENT_DATA.as_ptr(),
                    context,
                    None,
                ),
            ]
        };
        assert_eq!(rcs, [SQLITE_OK; 3]);
        trace
    }

    /// The connection's identity and the bytes its parsed schema occupies.
    #[expect(unsafe_code)]
    async fn schema_memory(conn: &mut SqliteConnection) -> (usize, i32) {
        let mut handle = conn.lock_handle().await.unwrap();
        let db = handle.as_raw_handle().as_ptr();
        let (mut used, mut highwater) = (0, 0);
        // SAFETY: the guard holds the connection exclusively for the call.
        let rc = unsafe {
            libsqlite3_sys::sqlite3_db_status(
                db,
                libsqlite3_sys::SQLITE_DBSTATUS_SCHEMA_USED,
                &mut used,
                &mut highwater,
                0,
            )
        };
        assert_eq!(rc, libsqlite3_sys::SQLITE_OK);
        (db as usize, used)
    }

    #[tokio::test]
    async fn slow_encoding_read_times_out_at_the_statement_budget() {
        let (_dir, path, _writer) = fixture().await;
        let delay = Duration::from_millis(400);
        let mut session = Session::open_pool(&path, Duration::from_millis(100), 1)
            .await
            .unwrap();
        session.schema_timeout = Duration::from_secs(3);
        let mut conn = session.pool.acquire().await.unwrap();
        let trace = trace_statements(&mut conn, delay).await;
        drop(conn);
        let start = Instant::now();
        let result = session.introspect().await;
        let elapsed = start.elapsed();
        assert!(trace.started("PRAGMA encoding"));
        session.timeout = Duration::from_secs(2);
        assert!(matches!(result, Err(SourceError::Timeout)), "{result:?}");
        assert!(elapsed < delay, "{elapsed:?}");
        assert_eq!(
            session
                .execute(&ReadQuery::count("main", "t"))
                .await
                .unwrap()[0][0]
                .1,
            Value::Integer(3)
        );
    }

    #[tokio::test]
    async fn cold_schema_load_is_interrupted_at_the_statement_budget() {
        // SQLite parses the schema while preparing a connection's first statement that needs it,
        // here `PRAGMA encoding`.
        const TABLES: usize = 400;
        const COLUMNS: usize = 100;
        let (_dir, path, mut writer) = fixture().await;
        let columns: Vec<_> = (0..COLUMNS)
            .map(|c| format!("c{c} INTEGER CHECK (c{c} BETWEEN {c} AND {c} + 100)"))
            .collect();
        let columns = columns.join(", ");
        let ddl: String = (0..TABLES)
            .map(|n| format!("CREATE TABLE w{n} ({columns});"))
            .collect();
        writer
            .execute(AssertSqlSafe(format!("BEGIN; {ddl} COMMIT;")))
            .await
            .unwrap();
        writer.close().await.unwrap();
        let mut session = Session::open_pool(&path, Duration::from_millis(10), 1)
            .await
            .unwrap();
        session.schema_timeout = Duration::from_secs(10);
        let mut conn = session.pool.acquire().await.unwrap();
        let trace = trace_statements(&mut conn, Duration::ZERO).await;
        let (worker, unloaded) = schema_memory(&mut conn).await;
        drop(conn);
        let result = session.introspect().await;
        assert!(
            matches!(result, Err(SourceError::Timeout)),
            "{:?}",
            result.map(|t| t.len())
        );
        // The checkout waits for the worker, so this observes where the worker stopped, whatever
        // the caller's timers did.
        let mut conn = session.pool.acquire().await.unwrap();
        assert_eq!(schema_memory(&mut conn).await, (worker, unloaded));
        // Between BEGIN and the rollback the worker only prepared the encoding read, and its
        // progress handler, not a caller timer or another error, stopped that preparation.
        assert_eq!(
            trace.events_since("BEGIN"),
            [
                Trace::ENCODING_AUTHORIZED,
                Trace::STOP_REQUESTED,
                "ROLLBACK"
            ]
        );
        drop(conn);
        session.timeout = Duration::from_secs(5);
        assert_eq!(
            session
                .execute(&ReadQuery::count("main", "t"))
                .await
                .unwrap()[0][0]
                .1,
            Value::Integer(3)
        );
        let mut conn = session.pool.acquire().await.unwrap();
        let (recovered, loaded) = schema_memory(&mut conn).await;
        assert_eq!(recovered, worker);
        assert!(trace.started("SELECT COUNT(*) FROM `main`.`t` LIMIT ?"));
        assert!(loaded > unloaded, "{loaded} <= {unloaded}");
    }
    #[tokio::test]
    async fn blocked_catalog_statement_times_out_before_schema_deadline() {
        let (_dir, path, mut writer) = fixture().await;
        let mut session = Session::open_pool(&path, Duration::from_millis(100), 1)
            .await
            .unwrap();
        session.schema_timeout = Duration::from_secs(3);
        writer.execute("BEGIN EXCLUSIVE").await.unwrap();
        let result = tokio::time::timeout(Duration::from_secs(1), session.introspect())
            .await
            .unwrap();
        assert!(matches!(result, Err(SourceError::Timeout)), "{result:?}");
        writer.execute("ROLLBACK").await.unwrap();
        assert_eq!(
            session
                .execute(&ReadQuery::count("main", "t"))
                .await
                .unwrap()[0][0]
                .1,
            Value::Integer(3)
        );
    }

    #[tokio::test]
    async fn busy_reads_wait_for_short_writes_and_classify_long_ones() {
        let (_dir, path, mut writer) = fixture().await;
        let s = Session::open_pool(&path, DEFAULT_TIMEOUT, 1).await.unwrap();
        let query = ReadQuery::count("main", "t");
        writer.execute("BEGIN EXCLUSIVE").await.unwrap();
        let read = s.execute(&query);
        let release = async {
            tokio::time::sleep(Duration::from_millis(40)).await;
            writer.execute("COMMIT").await.unwrap();
        };
        let (rows, ()) = tokio::join!(read, release);
        assert_eq!(rows.unwrap()[0][0].1, Value::Integer(3));
        writer.execute("BEGIN EXCLUSIVE").await.unwrap();
        assert_eq!(
            s.execute(&query).await,
            Err(SourceError::Query(DatabaseErrorKind::Busy))
        );
    }

    #[tokio::test]
    async fn lock_wait_uses_the_remaining_query_budget() {
        let (_dir, path, _writer) = fixture().await;
        let s = Session::open_pool(&path, Duration::from_millis(240), 1)
            .await
            .unwrap();
        let held = s.pool.acquire().await.unwrap();
        let query = ReadQuery::count("main", "t");
        let release = async {
            tokio::time::sleep(Duration::from_millis(60)).await;
            drop(held);
        };
        let (rows, ()) = tokio::join!(s.execute(&query), release);
        rows.unwrap();
        let wait: i64 = sqlx::query_scalar("PRAGMA busy_timeout")
            .fetch_one(&s.pool)
            .await
            .unwrap();
        assert!((1..=180).contains(&wait), "{wait} ms");
    }

    #[tokio::test]
    async fn progress_handler_is_cleared_on_return_to_pool() {
        let (_dir, path, _writer) = fixture().await;
        let s = Session::open_pool(&path, Duration::from_millis(100), 1)
            .await
            .unwrap();
        s.execute(&ReadQuery::count("main", "t")).await.unwrap();
        tokio::time::sleep(s.timeout).await;
        let sum: i64 = sqlx::query_scalar("WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM seq WHERE x<20000) SELECT sum(x) FROM seq").fetch_one(&s.pool).await.unwrap();
        assert_eq!(sum, 200010000);
    }

    #[tokio::test]
    async fn guard_runs_before_acquiring_a_worker() {
        let (_dir, path, _writer) = fixture().await;
        let s = Session::open_pool(&path, Duration::from_millis(100), 1)
            .await
            .unwrap();
        let _held = s.pool.acquire().await.unwrap();
        assert!(matches!(
            s.execute(&ReadQuery::count("main", "a\0b")).await,
            Err(SourceError::Guard(_))
        ));
        let unbindable = ReadQuery::count("main", "t").filter(Predicate::Equal(
            "name".into(),
            Value::NonUtf8Text(vec![0xff]),
        ));
        assert_eq!(
            s.execute(&unbindable).await,
            Err(SourceError::Query(DatabaseErrorKind::Other))
        );
    }

    #[tokio::test]
    async fn identifiers_resolve_as_columns() {
        let (_dir, path, mut writer) = fixture().await;
        writer
            .execute("CREATE TABLE odd (`a``b]` INTEGER)")
            .await
            .unwrap();
        writer.execute("INSERT INTO odd VALUES (42)").await.unwrap();
        let s = Session::open(&path, DEFAULT_TIMEOUT).await.unwrap();
        let column = ReadQuery::rows("main", "odd", vec!["a`b]".into()], 1);
        assert_eq!(
            s.execute(&column).await.unwrap()[0][0].1,
            Value::Integer(42)
        );
        let unknown = "private_column_name";
        for query in [
            ReadQuery::rows("main", "t", vec![unknown.into()], 1),
            ReadQuery::count("main", "t").filter(Predicate::Equal(
                unknown.into(),
                Value::Text(unknown.into()),
            )),
        ] {
            let err = s.execute(&query).await.unwrap_err();
            assert_eq!(err, SourceError::Query(DatabaseErrorKind::MissingColumn));
            assert!(!format!("{err} {err:?}").contains(unknown));
        }
        assert_eq!(
            s.execute(&ReadQuery::count("main", "absent")).await,
            Err(SourceError::Query(DatabaseErrorKind::MissingTable))
        );
    }

    #[cfg(unix)] // Windows forbids colons and question marks in filenames.
    #[tokio::test]
    async fn sqlite_uri_prefix_and_encoded_query_are_literal_filenames() {
        for suffix in [".db", ".db?mode=ro"] {
            // Opening by basename from the current directory keeps `file:` at the start of the path.
            let file = tempfile::Builder::new()
                .prefix("file:")
                .suffix(suffix)
                .tempfile_in(".")
                .unwrap();
            let path = file.path().canonicalize().unwrap();
            let mut writer = SqliteConnectOptions::new()
                .filename(&path)
                .connect()
                .await
                .unwrap();
            writer
                .execute("CREATE TABLE literal_file (x)")
                .await
                .unwrap();
            writer.close().await.unwrap();
            let name = path
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .replace('?', "%3F");
            let spec = format!("sqlite://{name}").parse().unwrap();
            let source = crate::source::Source::connect(&spec).await.unwrap();
            assert_eq!(
                source
                    .execute(&ReadQuery::count("main", "literal_file"))
                    .await
                    .unwrap()[0][0]
                    .1,
                Value::Integer(0)
            );
        }
    }

    #[tokio::test]
    async fn last_wal_reader_preserves_uncheckpointed_frames() {
        let (dir, path, mut writer) = fixture().await;
        writer.execute("PRAGMA journal_mode=WAL").await.unwrap();
        let main_before = fs::read(&path).unwrap();

        // Hold the original snapshot so the writer cannot checkpoint its final insert on close.
        let mut reader = SqliteConnectOptions::new()
            .filename(&path)
            .read_only(true)
            .connect()
            .await
            .unwrap();
        reader.execute("BEGIN").await.unwrap();
        let original: i64 = sqlx::query_scalar("SELECT count(*) FROM t")
            .fetch_one(&mut reader)
            .await
            .unwrap();
        assert_eq!(original, 3);
        writer
            .execute("INSERT INTO t (id) VALUES (4)")
            .await
            .unwrap();
        writer.close().await.unwrap();
        reader.close().await.unwrap();

        let wal_path = dir.path().join("fixture.db-wal");
        let wal_before = fs::read(&wal_path).unwrap();
        assert!(!wal_before.is_empty());
        assert_eq!(fs::read(&path).unwrap(), main_before);
        let session = Session::open(&path, DEFAULT_TIMEOUT).await.unwrap();
        let rows = session
            .execute(&ReadQuery::count("main", "t"))
            .await
            .unwrap();
        assert_eq!(rows[0][0].1, Value::Integer(4));
        session.pool.close().await;

        assert_eq!(fs::read(path).unwrap(), main_before);
        assert_eq!(fs::read(wal_path).unwrap(), wal_before);
        assert!(dir.path().join("fixture.db-shm").exists());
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

    #[cfg(unix)]
    #[tokio::test]
    async fn unopenable_files_and_missing_wal_side_files_report_cannot_open() {
        use std::os::unix::fs::PermissionsExt;
        struct Restore<'a>(&'a Path);
        impl Drop for Restore<'_> {
            fn drop(&mut self) {
                let _ = fs::set_permissions(self.0, fs::Permissions::from_mode(0o755));
            }
        }
        let (dir, path, mut writer) = fixture().await;
        writer.execute("PRAGMA journal_mode=WAL").await.unwrap();
        writer.close().await.unwrap();
        let _restore = Restore(dir.path());
        let wal = dir.path().join("fixture.db-wal");
        assert!(!wal.exists());
        let read = ReadQuery::rows("main", "t", vec![], 1);
        let first_read = async || {
            let session = Session::open(&path, DEFAULT_TIMEOUT).await.unwrap();
            session.execute(&read).await.unwrap_err()
        };

        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o555)).unwrap();
        if fs::write(dir.path().join("probe"), b"").is_ok() {
            return; // Permissions are not enforced for this user (root).
        }
        // SQLITE_READONLY_DIRECTORY: neither side file exists and neither can be created.
        assert_eq!(
            first_read().await,
            SourceError::Query(DatabaseErrorKind::CannotOpen)
        );

        // SQLITE_CANTOPEN: the -wal file exists but the -shm file cannot be created.
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(&wal, b"").unwrap();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o555)).unwrap();
        assert_eq!(
            first_read().await,
            SourceError::Query(DatabaseErrorKind::CannotOpen)
        );

        // An unreadable main file fails while connecting.
        fs::set_permissions(&path, fs::Permissions::from_mode(0o000)).unwrap();
        assert_eq!(
            Session::open(&path, DEFAULT_TIMEOUT).await.err(),
            Some(SourceError::Connect(DatabaseErrorKind::CannotOpen))
        );
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();

        // A folder the user cannot search hides the file itself.
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o000)).unwrap();
        assert_eq!(
            Session::open(&path, DEFAULT_TIMEOUT).await.err(),
            Some(SourceError::Connect(DatabaseErrorKind::CannotOpen))
        );
    }
}
