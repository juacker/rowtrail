use super::{CheckedRead, Session, Statement};
use crate::query::sqlite_catalog::CatalogPage;
use crate::query::{Direction, MAX_ROWS, Predicate, ReadQuery, Value};
use crate::schema::{RawColumn, RawForeignKey, RawTable};
use crate::source::{DatabaseErrorKind, SourceError};
use sqlx::{Connection, Row as _, SqliteConnection, TypeInfo, ValueRef, sqlite::SqliteRow};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::{Duration, Instant};

fn invalid_catalog() -> SourceError {
    SourceError::Query(DatabaseErrorKind::Other)
}
fn text_bytes(row: &SqliteRow, col: usize) -> Result<&[u8], SourceError> {
    let raw = row.try_get_raw(col).map_err(super::query_error)?;
    if raw.is_null() || raw.type_info().name() != "TEXT" {
        return Err(invalid_catalog());
    }
    row.try_get(col).map_err(super::query_error)
}
fn integer(row: &SqliteRow, col: usize) -> Result<i64, SourceError> {
    row.try_get::<Option<i64>, _>(col)
        .map_err(super::query_error)?
        .ok_or_else(invalid_catalog)
}
fn text(row: &SqliteRow, col: usize) -> Result<&str, SourceError> {
    std::str::from_utf8(text_bytes(row, col)?).map_err(|_| invalid_catalog())
}

fn skip_column_read(rootpage: i64, error: &SourceError) -> bool {
    // Among sqlite_schema table entries, only virtual tables have no b-tree root.
    rootpage == 0 && matches!(error, SourceError::Query(DatabaseErrorKind::Other))
}

struct Snapshot<'a> {
    conn: &'a mut SqliteConnection,
    deadline: Instant,
    timeout: Duration,
}
impl Snapshot<'_> {
    async fn fetch_raw(&mut self, query: CheckedRead) -> Result<Vec<SqliteRow>, SourceError> {
        self.fetch_statement(query.statement()).await
    }

    async fn fetch_statement(
        &mut self,
        statement: Statement,
    ) -> Result<Vec<SqliteRow>, SourceError> {
        let start = Instant::now();
        let timeout = self
            .timeout
            .min(self.deadline.saturating_duration_since(start));
        let fetch = super::fetch_interruptible(statement, self.conn, start, timeout);
        let result = tokio::time::timeout(timeout, fetch)
            .await
            .map_err(|_| SourceError::Timeout)?;
        if start.elapsed() >= timeout {
            return Err(SourceError::Timeout);
        }
        result
    }

    async fn pages(
        &mut self,
        mut offset: u32,
        page: impl Fn(u32) -> Result<CheckedRead, SourceError>,
    ) -> Result<Vec<SqliteRow>, SourceError> {
        let mut all = Vec::new();
        loop {
            let batch = self.fetch_raw(page(offset)?).await?;
            let finished = batch.len() < MAX_ROWS as usize;
            all.extend(batch);
            if finished {
                return Ok(all);
            }
            offset = offset.checked_add(MAX_ROWS).ok_or_else(invalid_catalog)?;
        }
    }
    async fn metadata(
        &mut self,
        page: CatalogPage,
        name: &str,
    ) -> Result<Vec<SqliteRow>, SourceError> {
        self.pages(0, |offset| CheckedRead::catalog(page, name, offset))
            .await
    }
    async fn read(&mut self) -> Result<Vec<RawTable>, SourceError> {
        let mut tables = Vec::new();
        // A fixed statement outside the generated-read guard, like the session's busy_timeout.
        let encoding: String = self
            .fetch_statement(sqlx::query("PRAGMA encoding"))
            .await?
            .first()
            .ok_or_else(invalid_catalog)?
            .try_get(0)
            .map_err(super::query_error)?;
        let utf16_text = encoding.starts_with("UTF-16");
        let entries = self
            .pages(0, |offset| {
                CheckedRead::rows(
                    &ReadQuery::rows(
                        "main",
                        "sqlite_schema",
                        vec!["name".into(), "rootpage".into()],
                        MAX_ROWS,
                    )
                    .filter(Predicate::Equal("type".into(), Value::Text("table".into())))
                    .order_by("name", Direction::Asc)
                    .offset(offset),
                )
            })
            .await?;
        let mut names = Vec::new();
        for row in &entries {
            if let Ok(name) = std::str::from_utf8(text_bytes(row, 0)?) {
                names.push((name, integer(row, 1)?));
            }
        }
        let mut stats = if names.iter().any(|(name, _)| *name == "sqlite_stat1") {
            self.statistics().await?
        } else {
            HashMap::new()
        };
        let strict_tables = self
            .pages(0, |offset| {
                CheckedRead::rows(
                    &ReadQuery::rows("temp", "pragma_table_list", vec!["name".into()], MAX_ROWS)
                        .filter(Predicate::Equal(
                            "schema".into(),
                            Value::Text("main".into()),
                        ))
                        .filter(Predicate::Equal("strict".into(), Value::Integer(1)))
                        .order_by("name", Direction::Asc)
                        .offset(offset),
                )
            })
            .await?;
        let mut strict_names = HashSet::new();
        for row in &strict_tables {
            if let Ok(name) = std::str::from_utf8(text_bytes(row, 0)?) {
                strict_names.insert(name);
            }
        }
        for (name, rootpage) in names {
            if name.to_ascii_lowercase().starts_with("sqlite_") {
                continue;
            }
            let first_page = self
                .fetch_raw(CheckedRead::catalog(CatalogPage::Columns, name, 0)?)
                .await;
            let mut columns = match first_page {
                Ok(rows) => rows,
                Err(error) if skip_column_read(rootpage, &error) => continue,
                Err(error) => return Err(error),
            };
            if columns.len() == MAX_ROWS as usize {
                columns.extend(
                    self.pages(MAX_ROWS, |offset| {
                        CheckedRead::catalog(CatalogPage::Columns, name, offset)
                    })
                    .await?,
                );
            }
            if let Some(table) = self
                .table(
                    name,
                    columns,
                    stats.remove(name).unwrap_or_default(),
                    strict_names.contains(name),
                    utf16_text,
                )
                .await?
            {
                tables.push(table);
            }
        }
        resolve_foreign_keys(&mut tables);
        Ok(tables)
    }
    async fn statistics(
        &mut self,
    ) -> Result<HashMap<String, HashMap<Option<String>, u64>>, SourceError> {
        let mut stats = HashMap::new();
        let rows = self
            .pages(0, |offset| {
                CheckedRead::rows(
                    &ReadQuery::rows(
                        "main",
                        "sqlite_stat1",
                        vec!["tbl".into(), "idx".into(), "stat".into()],
                        MAX_ROWS,
                    )
                    .order_by("rowid", Direction::Asc)
                    .offset(offset),
                )
            })
            .await?;
        for r in rows {
            let Ok(Some(stat)) = r.try_get::<Option<&str>, _>(2) else {
                continue;
            };
            let Some(count) = stat
                .split_whitespace()
                .next()
                .and_then(|n| n.parse::<u64>().ok())
            else {
                continue;
            };
            let Ok(index) = r.try_get::<Option<String>, _>(1) else {
                continue;
            };
            let Ok(Some(table)) = r.try_get::<Option<String>, _>(0) else {
                continue;
            };
            stats
                .entry(table)
                .or_insert_with(HashMap::new)
                .insert(index, count);
        }
        Ok(stats)
    }
    async fn table(
        &mut self,
        name: &str,
        columns: Vec<SqliteRow>,
        mut stats: HashMap<Option<String>, u64>,
        strict: bool,
        utf16_text: bool,
    ) -> Result<Option<RawTable>, SourceError> {
        let mut table = RawTable {
            schema: "main".into(),
            name: name.into(),
            columns: vec![],
            primary_key: vec![],
            unique_constraints: vec![],
            foreign_keys: vec![],
            row_estimate: stats.remove(&None),
            utf16_text,
        };
        let mut pk = BTreeMap::new();
        for row in columns {
            let Ok(column) = std::str::from_utf8(text_bytes(&row, 0)?) else {
                return Ok(None);
            };
            // Hidden implementation columns of virtual tables are excluded.
            if integer(&row, 4)? == 1 {
                continue;
            }
            let pos = integer(&row, 3)?;
            if pos > 0 {
                pk.insert(pos, column.to_owned());
            }
            let sql_type = String::from_utf8_lossy(text_bytes(&row, 1)?).into_owned();
            let mixed_integer_text_storage = if sql_type.is_empty() {
                // table_xinfo reports both absent and explicitly empty type names as empty.
                true
            } else if strict {
                sql_type.eq_ignore_ascii_case("ANY")
            } else {
                let ty = sql_type.to_ascii_uppercase();
                // INT and text affinities take precedence over BLOB in compound type names.
                ty.contains("BLOB")
                    && !["INT", "CHAR", "CLOB", "TEXT"]
                        .iter()
                        .any(|part| ty.contains(part))
            };
            table.columns.push(RawColumn {
                mixed_integer_text_storage,
                name: column.into(),
                sql_type,
                nullable: integer(&row, 2)? == 0,
            });
        }
        table.primary_key = pk.into_values().collect();
        let mut pk_index = false;
        for row in self.metadata(CatalogPage::Indexes, name).await? {
            // Partial indexes cannot establish a full-table key or row estimate.
            if integer(&row, 3)? != 0 {
                continue;
            }
            let index = text(&row, 0)?;
            let origin = text(&row, 2)?;
            let count = stats.remove(&Some(index.into()));
            table.row_estimate = table.row_estimate.or(count);
            if origin == "pk" {
                pk_index = true;
                continue;
            }
            if integer(&row, 1)? == 0 {
                continue;
            }
            let cols = self.metadata(CatalogPage::IndexColumns, index).await?;
            // Expression terms and rowid have no declared column name.
            let names = cols
                .iter()
                .map(|r| r.try_get::<Option<String>, _>(0))
                .collect::<Result<Option<Vec<_>>, _>>()
                .map_err(super::query_error)?;
            if let Some(names) = names {
                table.unique_constraints.push(names);
            }
        }
        // WITHOUT ROWID primary index statistics use the table name.
        if pk_index {
            table.row_estimate = table
                .row_estimate
                .or_else(|| stats.remove(&Some(name.into())));
        }
        if !pk_index
            && let [key] = table.primary_key.as_slice()
            && let Some(col) = table
                .columns
                .iter_mut()
                .find(|c| c.name == *key && c.sql_type.eq_ignore_ascii_case("INTEGER"))
        {
            col.nullable = false;
        }
        let rows = self.metadata(CatalogPage::ForeignKeys, name).await?;
        // PRAGMA rows are ordered by constraint id, then by column position.
        'keys: for key in rows.chunk_by(|a, b| a.get::<i64, _>(0) == b.get::<i64, _>(0)) {
            let Ok(target) = std::str::from_utf8(text_bytes(&key[0], 1)?) else {
                continue;
            };
            let mut fk = RawForeignKey {
                columns: vec![],
                target_schema: "main".into(),
                target_table: target.into(),
                target_columns: vec![],
            };
            for row in key {
                fk.columns.push(text(row, 2)?.into());
                if !row.try_get_raw(3).map_err(super::query_error)?.is_null() {
                    let Ok(column) = std::str::from_utf8(text_bytes(row, 3)?) else {
                        continue 'keys;
                    };
                    fk.target_columns.push(column.into());
                }
            }
            table.foreign_keys.push(fk);
        }
        Ok(Some(table))
    }
}

/// SQLite retains the spelling in REFERENCES and leaves an implicit target key NULL.
fn resolve_foreign_keys(tables: &mut [RawTable]) {
    let parents: HashMap<_, _> = tables
        .iter()
        .map(|t| {
            (
                t.name.to_ascii_lowercase(),
                (
                    t.name.clone(),
                    t.primary_key.clone(),
                    t.columns
                        .iter()
                        .map(|c| (c.name.to_ascii_lowercase(), c.name.clone()))
                        .collect::<HashMap<_, _>>(),
                ),
            )
        })
        .collect();
    for t in tables {
        t.foreign_keys.retain_mut(|fk| {
            let Some((name, pk, cols)) = parents.get(&fk.target_table.to_ascii_lowercase()) else {
                return false;
            };
            fk.target_table.clone_from(name);
            if fk.target_columns.is_empty() {
                fk.target_columns.clone_from(pk);
            }
            for col in &mut fk.target_columns {
                let Some(actual) = cols.get(&col.to_ascii_lowercase()) else {
                    return false;
                };
                col.clone_from(actual);
            }
            for col in &mut fk.columns {
                let Some(actual) = t.columns.iter().find(|c| c.name.eq_ignore_ascii_case(col))
                else {
                    return false;
                };
                col.clone_from(&actual.name);
            }
            fk.columns.len() == fk.target_columns.len()
        });
    }
}

impl Session {
    /// Estimates use sqlite_stat1 entries for full-table indexes or tables. Without statistics
    /// the estimate is unknown. All pages share a transaction.
    pub(in crate::source) async fn introspect(&self) -> Result<Vec<RawTable>, SourceError> {
        let deadline = Instant::now() + self.schema_timeout;
        tokio::time::timeout_at(deadline.into(), async {
            let mut conn = self.pool.acquire().await.map_err(super::query_error)?;
            super::set_busy_timeout(&mut conn, self.timeout.min(self.schema_timeout)).await?;
            let mut tx = conn.begin().await.map_err(super::query_error)?;
            let result = Snapshot {
                conn: &mut tx,
                deadline,
                timeout: self.timeout,
            }
            .read()
            .await?;
            tx.rollback().await.map_err(super::query_error)?;
            if Instant::now() >= deadline {
                return Err(SourceError::Timeout);
            }
            Ok(result)
        })
        .await
        .map_err(|_| SourceError::Timeout)?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn snapshot_interrupts_a_running_statement_and_releases_the_worker() {
        let (_dir, path) = super::super::tests::slow_view_fixture().await;
        let session = Session::open_pool(&path, Duration::from_millis(100), 1)
            .await
            .unwrap();
        let mut conn = session.pool.acquire().await.unwrap();
        let mut tx = conn.begin().await.unwrap();
        let mut snapshot = Snapshot {
            conn: &mut tx,
            deadline: Instant::now() + Duration::from_secs(5),
            timeout: session.timeout,
        };
        let count = CheckedRead::rows(&ReadQuery::count("main", "slow")).unwrap();
        let result = tokio::time::timeout(Duration::from_secs(1), snapshot.fetch_raw(count))
            .await
            .expect("running statement exceeded the watchdog");
        assert!(matches!(result, Err(SourceError::Timeout)));
        drop(tx);
        drop(conn);
        assert_eq!(
            session
                .execute(&ReadQuery::count("main", "t"))
                .await
                .unwrap()[0][0]
                .1,
            Value::Integer(3)
        );
    }

    #[test]
    fn first_column_read_skips_only_other_errors_on_virtual_tables() {
        let error = SourceError::Query(DatabaseErrorKind::Other);
        assert!(skip_column_read(0, &error));
        assert!(!skip_column_read(2, &error));
        assert!(!skip_column_read(
            0,
            &SourceError::Query(DatabaseErrorKind::Busy)
        ));
        assert!(!skip_column_read(0, &SourceError::Timeout));
    }
}
