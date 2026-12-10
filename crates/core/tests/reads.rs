use Engine::*;
use rowtrail_core::{
    query::{Direction, MAX_ROWS, Predicate, ReadQuery, Value},
    readonly::assert_select,
    source::{ConnectionSpec, Engine, Source, SourceError},
};

#[tokio::test]
async fn urls_and_failures_keep_credentials_private() {
    for (scheme, engine) in [
        ("postgres", Postgres),
        ("postgresql", Postgres),
        ("mysql", Mysql),
        ("mariadb", Mysql),
        ("mssql", Mssql),
        ("sqlserver", Mssql),
    ] {
        let spec: ConnectionSpec = format!("{scheme}://user:s%40cr%3At!@host:1433/db")
            .parse()
            .unwrap();
        assert_eq!(spec.engine(), engine);
        assert_eq!(spec.database(), "db");
        let err = Source::connect(&spec).await.err().unwrap();
        assert_eq!(err, SourceError::UnsupportedEngine(engine));
        for display in [format!("{spec:?}"), spec.to_string(), err.to_string()] {
            assert!(!display.contains("s%40cr") && !display.contains("s@cr"));
        }
    }
    for url in ["sqlite:///tmp/a%20b.db", "sqlite://a%20b.db"] {
        let spec: ConnectionSpec = url.parse().unwrap();
        assert_eq!(spec.engine(), Sqlite);
        assert_eq!(spec.database(), "a b.db");
    }
    for url in [
        "unknown://secret@host/db",
        "mysql://user:secret@/db",
        "postgres://host",
        "mssql://user:secret@host:bad/db",
        "sqlite://",
        "sqlite://db?mode=rw",
        "sqlite:///",
    ] {
        let err = url.parse::<ConnectionSpec>().unwrap_err();
        assert_eq!(err, SourceError::InvalidUrl);
        assert!(!format!("{err} {err:?}").contains("secret"));
    }
}

#[test]
fn chooser_uris_require_a_local_absolute_utf8_path_and_decode_once() {
    for prefix in ["file:///", "file:/", "file://localhost/"] {
        let uri = format!("{prefix}private/a%20%23%3F%25%2520%C3%A1.db");
        let spec = ConnectionSpec::from_file_uri(&uri).unwrap();
        assert_eq!(spec.database(), "a #?%%20á.db");
        assert!(!format!("{spec:?}").contains("private"));
    }
    for uri in [
        "file:relative",
        "file://host/a",
        "file:////host/a",
        "https://host/a",
        "file:///",
        "file:///dir/",
        "file:///a?rw",
        "file:///a#b",
        "file:///a%FF",
        "file:///a%00",
        "file:///a%2",
    ] {
        assert_eq!(
            ConnectionSpec::from_file_uri(uri).unwrap_err(),
            SourceError::InvalidUrl
        );
    }
}

#[test]
fn derived_tables_and_nested_joins_are_accepted() {
    for sql in [
        "SELECT * FROM (SELECT a FROM t) AS s",
        "SELECT * FROM (t JOIN u ON t.id = u.id) AS joined",
    ] {
        assert!(assert_select(sql, Postgres).is_ok(), "rejected {sql}");
    }
}

#[test]
fn only_single_plain_reads_are_accepted() {
    for sql in [
        "SELECT 1",
        "WITH a AS (SELECT 1) SELECT * FROM a",
        "SELECT 1 UNION SELECT 2 INTERSECT SELECT 3",
        "SELECT COUNT(*) FROM users",
    ] {
        assert_select(sql, Postgres).unwrap();
    }
    for sql in [
        "INSERT INTO t VALUES (1)",
        "UPDATE t SET x = 1",
        "DELETE FROM t",
        "MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE",
        "DROP TABLE t",
        "CREATE TABLE t (x INT)",
        "ALTER TABLE t ADD x INT",
        "TRUNCATE t",
        "PRAGMA query_only=OFF",
        "ATTACH DATABASE 'x' AS a",
        "SET a = 1",
        "CALL f()",
        "EXEC f",
        "SELECT 1; SELECT 2",
        "SELECT 1; DROP TABLE t",
        "WITH x AS (DELETE FROM t RETURNING x) SELECT * FROM x",
        "SELECT * FROM (WITH x AS (DELETE FROM t RETURNING x) SELECT * FROM x) s",
        "SELECT * FROM a JOIN (b JOIN series(1) AS c ON b.id = c.id) ON a.id = b.id",
        "SELECT 1 INTO t",
        "SELECT 1 UNION SELECT 1 INTO t",
        "SELECT * FROM t FOR UPDATE",
        "SELECT * FROM (SELECT * FROM t FOR SHARE) s",
        "VALUES (1)",
        "SELECT (",
        "SELECT * FROM t WITH (UPDLOCK)",
        "SELECT 1 /*!50000 INTO OUTFILE 'x' */",
    ] {
        for engine in [Sqlite, Postgres, Mysql, Mssql] {
            assert!(
                assert_select(sql, engine).is_err(),
                "{engine:?} accepted {sql}"
            );
        }
    }
}

#[test]
fn functions_are_allowlisted_in_subqueries_and_from() {
    for engine in [Sqlite, Postgres, Mysql, Mssql] {
        for f in [
            "nextval",
            "setval",
            "pg_advisory_lock",
            "lo_import",
            "dblink_exec",
            "load_extension",
            "writefile",
            "custom",
            "other.lower",
        ] {
            for sql in [
                format!("SELECT (SELECT {f}(1))"),
                format!("SELECT * FROM {f}(1)"),
            ] {
                assert!(
                    assert_select(&sql, engine).is_err(),
                    "{engine:?} accepted {sql}"
                );
            }
        }
        assert!(assert_select("SELECT * FROM pragma_table_info('t')", engine).is_err());
    }
}

#[test]
fn rendered_queries_parse_and_bind_in_every_dialect() {
    for engine in [Sqlite, Postgres, Mysql, Mssql] {
        for name in ["order", "a\"b`c]d;--", "é", "a.b"] {
            for offset in [0, 5] {
                for limit in [0, 1, 1000, 1001, u32::MAX] {
                    let secret = "v' OR 1 = 1 -- !%_[";
                    let query = ReadQuery::rows(name, name, vec![name.into()], limit)
                        .filter(Predicate::Equal(name.into(), Value::Text(secret.into())))
                        .filter(Predicate::Prefix(name.into(), secret.into()))
                        .order_by(name, Direction::Desc)
                        .offset(offset);
                    let (sql, args) = query.render(engine);
                    assert!(!sql.contains(secret));
                    assert!(sql.contains(" ESCAPE '!'") && sql.contains(" AND "));
                    assert!(args.contains(&Value::Text(secret.into())));
                    if engine == Mssql {
                        assert!(args.contains(&Value::Text("v' OR 1 = 1 -- !!!%!_![%".into())));
                    }
                    assert!(args.contains(&Value::Integer(limit.min(MAX_ROWS).into())));
                    assert!(
                        assert_select(&sql, engine).is_ok(),
                        "{engine:?} rejected {sql}"
                    );
                    for q in [
                        ReadQuery::count(name, name),
                        ReadQuery::rows(name, name, vec![], limit).offset(offset),
                    ] {
                        let (sql, _) = q.render(engine);
                        assert!(
                            assert_select(&sql, engine).is_ok(),
                            "{engine:?} rejected {sql}"
                        );
                    }
                }
            }
        }
    }
}

#[test]
fn sqlite_datetime_prefix_limits_typeof_to_the_storage_check() {
    let name = "created`at";
    let read = ReadQuery::rows("main", "t", vec![], 3)
        .filter(Predicate::DatetimePrefix(name.into(), "2024-01-01".into()));
    for engine in [Sqlite, Postgres, Mysql, Mssql] {
        let (sql, args) = read.render(engine);
        assert_eq!(
            sql.contains("typeof(`created``at`) = 'text'"),
            engine == Sqlite
        );
        assert!(args.contains(&Value::Text("2024-01-01%".into())));
        assert_select(&sql, engine).unwrap();
        if engine != Sqlite {
            assert!(assert_select(&read.render(Sqlite).0, engine).is_err());
        }
    }
    for check in [
        "typeof(`ts`) = 'blob'",
        "typeof(`ts`) = ?",
        "typeof(`ts`) LIKE 'text'",
        "'text' = typeof(`ts`)",
        "typeof(ts) = 'text'",
        "typeof('ts') = 'text'",
        "typeof(t.ts) = 'text'",
        "typeof(lower(`ts`)) = 'text'",
        "typeof(*) = 'text'",
        "typeof(`ts`, `ts`) = 'text'",
        "typeof(DISTINCT `ts`) = 'text'",
        "typeof(`ts`) OVER () = 'text'",
        "main.typeof(`ts`) = 'text'",
        "upper(`ts`) = 'text'",
    ] {
        let sql = format!("SELECT * FROM t WHERE {check} AND LOWER(`ts`) LIKE LOWER(?) ESCAPE '!'");
        assert!(assert_select(&sql, Sqlite).is_err(), "accepted {sql}");
    }
    for sql in [
        "SELECT typeof(`ts`) = 'text' FROM t",
        "SELECT * FROM t WHERE typeof(`ts`) = 'text' AND 1",
        "SELECT * FROM t WHERE typeof(`ts`) = 'text' AND LOWER(`other`) LIKE LOWER(?) ESCAPE '!'",
        "SELECT typeof(`ts`) FROM t WHERE typeof(`ts`) = 'text' AND LOWER(`ts`) LIKE LOWER(?) ESCAPE '!'",
        "SELECT * FROM t WHERE typeof(`ts`) = 'text' AND typeof(`ts`) = 'text'",
    ] {
        assert!(assert_select(sql, Sqlite).is_err(), "accepted {sql}");
    }
}

#[test]
fn dialect_features_outside_the_builder_are_rejected() {
    use sqlparser::{
        dialect::{Dialect, MsSqlDialect, MySqlDialect, PostgreSqlDialect},
        parser::Parser,
    };
    for (engine, sql) in [
        (Postgres, "SELECT * FROM LATERAL nextval('s')"),
        (
            Mysql,
            "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS(x INT PATH '$')) AS jt",
        ),
        (Mssql, "SELECT * FROM OPENJSON('[]')"),
        (
            Mssql,
            "SELECT * FROM t PIVOT (COUNT(x) FOR y IN ([a])) AS p",
        ),
        (Postgres, r#"SELECT "LOWER"(a)"#),
        (Mssql, "SELECT [LOWER](a)"),
        (Mysql, "SELECT @a := 1"),
        (Postgres, "SELECT a || b"),
        (Postgres, "SELECT a @@ b"),
        (Postgres, "SELECT a + b"),
        (Postgres, "SELECT a < b"),
        (Postgres, "SELECT CASE WHEN x THEN y END"),
        (Mssql, "SELECT a FROM t FOR XML PATH('x')"),
        (Mysql, "SELECT SQL_CALC_FOUND_ROWS a FROM t"),
    ] {
        let dialect: &dyn Dialect = match engine {
            Postgres => &PostgreSqlDialect {},
            Mysql => &MySqlDialect {},
            Mssql => &MsSqlDialect {},
            Sqlite => unreachable!(),
        };
        Parser::parse_sql(dialect, sql).unwrap_or_else(|e| panic!("{sql}: {e}"));
        assert!(
            assert_select(sql, engine).is_err(),
            "{engine:?} accepted {sql}"
        );
    }
}
