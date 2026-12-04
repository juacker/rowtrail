use super::{CheckedRead, Session};
use crate::query::sqlite_catalog::CatalogPage;
use crate::query::{Direction, MAX_ROWS, Predicate, ReadQuery, Value};
use crate::schema::{RawColumn, RawForeignKey, RawTable};
use crate::source::{DatabaseErrorKind, Row, SourceError};
use sqlx::{Connection, SqliteConnection};
use std::collections::{BTreeMap, HashMap};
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

fn is_virtual_table(sql: &str) -> bool {
    const PREFIX: &str = "CREATE VIRTUAL TABLE";
    sql.trim_start()
        .get(..PREFIX.len())
        .is_some_and(|s| s.eq_ignore_ascii_case(PREFIX))
}

struct Snapshot<'a> {
    conn: &'a mut SqliteConnection,
    start: Instant,
    timeout: Duration,
}
impl Snapshot<'_> {
    async fn pages(
        &mut self,
        page: impl Fn(u32) -> Result<CheckedRead, SourceError>,
    ) -> Result<Vec<Row>, SourceError> {
        let mut all = Vec::new();
        loop {
            let offset = u32::try_from(all.len()).map_err(|_| invalid_catalog())?;
            let batch = page(offset)?
                .fetch(self.conn, self.start, self.timeout)
                .await?;
            let finished = batch.len() < MAX_ROWS as usize;
            all.extend(batch);
            if finished {
                return Ok(all);
            }
        }
    }
    async fn metadata(&mut self, page: CatalogPage, name: &str) -> Result<Vec<Row>, SourceError> {
        self.pages(|offset| CheckedRead::catalog(page, name, offset))
            .await
    }
    async fn read(&mut self) -> Result<Vec<RawTable>, SourceError> {
        let mut tables = Vec::new();
        let entries = self
            .pages(|offset| {
                CheckedRead::rows(
                    &ReadQuery::rows(
                        "main",
                        "sqlite_schema",
                        vec!["name".into(), "sql".into()],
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
            .map(|row| Ok((text(&row[0].1)?, text(&row[1].1)?)))
            .collect::<Result<Vec<_>, SourceError>>()?;
        let mut stats = if entries.iter().any(|(name, _)| *name == "sqlite_stat1") {
            self.statistics().await?
        } else {
            HashMap::new()
        };
        for (name, sql) in entries {
            if name.to_ascii_lowercase().starts_with("sqlite_") {
                continue;
            }
            match self
                .table(name, stats.remove(name).unwrap_or_default())
                .await
            {
                Ok(table) => tables.push(table),
                Err(SourceError::Query(DatabaseErrorKind::Other)) if is_virtual_table(sql) => {
                    continue;
                }
                Err(error) => return Err(error),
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
            .pages(|offset| {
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
        mut stats: HashMap<Option<String>, u64>,
    ) -> Result<RawTable, SourceError> {
        let mut table = RawTable {
            schema: "main".into(),
            name: name.into(),
            columns: vec![],
            primary_key: vec![],
            unique_constraints: vec![],
            foreign_keys: vec![],
            row_estimate: stats.remove(&None),
        };
        let mut pk = BTreeMap::new();
        for row in self.metadata(CatalogPage::Columns, name).await? {
            // Hidden implementation columns of virtual tables are excluded.
            if integer(&row[4].1)? == 1 {
                continue;
            }
            let column = text(&row[0].1)?;
            let pos = integer(&row[3].1)?;
            if pos > 0 {
                pk.insert(pos, column.to_owned());
            }
            table.columns.push(RawColumn {
                name: column.into(),
                sql_type: text(&row[1].1)?.into(),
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
    /// the estimate is unknown. All pages share a transaction and a single timeout budget.
    pub(in crate::source) async fn introspect(&self) -> Result<Vec<RawTable>, SourceError> {
        let start = Instant::now();
        tokio::time::timeout(self.timeout, async {
            let mut conn = self.acquire(start).await?;
            let mut tx = conn.begin().await.map_err(super::query_error)?;
            let result = Snapshot {
                conn: &mut tx,
                start,
                timeout: self.timeout,
            }
            .read()
            .await?;
            tx.rollback().await.map_err(super::query_error)?;
            Ok(result)
        })
        .await
        .map_err(|_| SourceError::Timeout)?
    }
}
