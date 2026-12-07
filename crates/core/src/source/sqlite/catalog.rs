use super::{CheckedRead, Session, Statement};
use crate::query::sqlite_catalog::CatalogPage;
use crate::query::{Direction, MAX_ROWS, Predicate, ReadQuery, Value};
use crate::schema::{RawColumn, RawForeignKey, RawTable};
use crate::source::{DatabaseErrorKind, Row, SourceError};
use sqlx::{Connection, Row as _, SqliteConnection, sqlite::SqliteRow};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::time::{Duration, Instant};

fn invalid_catalog() -> SourceError {
    SourceError::Query(DatabaseErrorKind::Other)
}
fn text(value: &Value) -> Result<&str, SourceError> {
    match value {
        Value::Text(s) => Ok(s),
        _ => Err(invalid_catalog()),
    }
}
fn integer(value: &Value) -> Result<i64, SourceError> {
    match value {
        Value::Integer(i) => Ok(*i),
        _ => Err(invalid_catalog()),
    }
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
    ) -> Result<Vec<Row>, SourceError> {
        let mut all = Vec::new();
        loop {
            let batch = self.fetch_raw(page(offset)?).await?;
            let finished = batch.len() < MAX_ROWS as usize;
            for row in &batch {
                all.push(super::decode(row)?);
            }
            if finished {
                return Ok(all);
            }
            offset = offset.checked_add(MAX_ROWS).ok_or_else(invalid_catalog)?;
        }
    }
    async fn metadata(&mut self, page: CatalogPage, name: &str) -> Result<Vec<Row>, SourceError> {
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
        let entries = entries
            .iter()
            .map(|row| Ok((text(&row[0].1)?, integer(&row[1].1)?)))
            .collect::<Result<Vec<_>, SourceError>>()?;
        let mut stats = if entries.iter().any(|(name, _)| *name == "sqlite_stat1") {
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
        let strict_names = strict_tables
            .iter()
            .map(|row| text(&row[0].1))
            .collect::<Result<HashSet<_>, _>>()?;
        for (name, rootpage) in entries {
            if name.to_ascii_lowercase().starts_with("sqlite_") {
                continue;
            }
            let first_page = self
                .fetch_raw(CheckedRead::catalog(CatalogPage::Columns, name, 0)?)
                .await;
            let raw = match first_page {
                Ok(rows) => rows,
                Err(error) if skip_column_read(rootpage, &error) => continue,
                Err(error) => return Err(error),
            };
            let mut columns = raw
                .iter()
                .map(super::decode)
                .collect::<Result<Vec<_>, _>>()?;
            if columns.len() == MAX_ROWS as usize {
                columns.extend(
                    self.pages(MAX_ROWS, |offset| {
                        CheckedRead::catalog(CatalogPage::Columns, name, offset)
                    })
                    .await?,
                );
            }
            tables.push(
                self.table(
                    name,
                    columns,
                    stats.remove(name).unwrap_or_default(),
                    strict_names.contains(name),
                    utf16_text,
                )
                .await?,
            );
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
            let Value::Text(stat) = &r[2].1 else { continue };
            let Some(count) = stat
                .split_whitespace()
                .next()
                .and_then(|n| n.parse::<u64>().ok())
            else {
                continue;
            };
            let index = match &r[1].1 {
                Value::Null => None,
                Value::Text(idx) => Some(idx.clone()),
                _ => continue,
            };
            let Value::Text(table) = &r[0].1 else {
                continue;
            };
            stats
                .entry(table.clone())
                .or_insert_with(HashMap::new)
                .insert(index, count);
        }
        Ok(stats)
    }
    async fn table(
        &mut self,
        name: &str,
        columns: Vec<Row>,
        mut stats: HashMap<Option<String>, u64>,
        strict: bool,
        utf16_text: bool,
    ) -> Result<RawTable, SourceError> {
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
            // Hidden implementation columns of virtual tables are excluded.
            if integer(&row[4].1)? == 1 {
                continue;
            }
            let column = text(&row[0].1)?;
            let pos = integer(&row[3].1)?;
            if pos > 0 {
                pk.insert(pos, column.to_owned());
            }
            let sql_type = text(&row[1].1)?;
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
                sql_type: sql_type.into(),
                nullable: integer(&row[2].1)? == 0,
            });
        }
        table.primary_key = pk.into_values().collect();
        let mut pk_index = false;
        for row in self.metadata(CatalogPage::Indexes, name).await? {
            // Partial indexes cannot establish a full-table key or row estimate.
            if integer(&row[3].1)? != 0 {
                continue;
            }
            let index = text(&row[0].1)?;
            let origin = text(&row[2].1)?;
            let count = stats.remove(&Some(index.into()));
            table.row_estimate = table.row_estimate.or(count);
            if origin == "pk" {
                pk_index = true;
                continue;
            }
            if integer(&row[1].1)? == 0 {
                continue;
            }
            let cols = self.metadata(CatalogPage::IndexColumns, index).await?;
            // Expression terms and rowid have no declared column name.
            if cols.iter().any(|r| r[0].1 == Value::Null) {
                continue;
            }
            table.unique_constraints.push(
                cols.iter()
                    .map(|r| text(&r[0].1).map(str::to_owned))
                    .collect::<Result<_, _>>()?,
            );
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
        let mut fks = BTreeMap::new();
        for row in self.metadata(CatalogPage::ForeignKeys, name).await? {
            let target = text(&row[1].1)?;
            let fk = fks
                .entry(integer(&row[0].1)?)
                .or_insert_with(|| RawForeignKey {
                    columns: vec![],
                    target_schema: "main".into(),
                    target_table: target.into(),
                    target_columns: vec![],
                });
            fk.columns.push(text(&row[2].1)?.into());
            if row[3].1 != Value::Null {
                fk.target_columns.push(text(&row[3].1)?.into());
            }
        }
        table.foreign_keys = fks.into_values().collect();
        Ok(table)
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
