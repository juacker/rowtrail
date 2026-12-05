//! Bounded value search over a caller-selected set of introspected sources.
use crate::{
    infer::{Family, family},
    query::{Predicate, ReadQuery, Value},
    row::RowRef,
    schema::{Column, Entity, Schema, Semantic},
    source::{Source, SourceError},
};
use futures_util::future::join_all;
use serde::Serialize;
use std::time::Instant;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum QueryKind {
    Email,
    Uuid,
    Integer,
    Number,
    Date,
    Text,
}

#[derive(Debug, thiserror::Error)]
#[error("search value is empty")]
pub struct EmptyQuery;

fn date(s: &str) -> bool {
    let mut parts = s.split('-');
    let mut digits = |width| {
        parts
            .next()
            .filter(|part| part.len() == width && part.bytes().all(|b| b.is_ascii_digit()))
            .and_then(|part| part.parse::<u32>().ok())
    };
    let (Some(year), Some(month), Some(day)) = (digits(4), digits(2), digits(2)) else {
        return false;
    };
    let last = match month {
        2 if year.is_multiple_of(400) || year.is_multiple_of(4) && !year.is_multiple_of(100) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        _ => return false,
    };
    parts.next().is_none() && (1..=last).contains(&day)
}

fn classify(q: &str) -> (QueryKind, Value) {
    let kind = if q.split_once('@').is_some_and(|(local, domain)| {
        !local.is_empty()
            && !domain.contains('@')
            && domain.contains('.')
            && domain.split('.').all(|part| !part.is_empty())
            && !q.chars().any(char::is_whitespace)
    }) {
        QueryKind::Email
    } else if q.len() == 36
        && q.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
    {
        QueryKind::Uuid
    } else if let Ok(i) = q.parse::<i64>() {
        return (QueryKind::Integer, Value::Integer(i));
    } else if let Ok(n) = q.parse::<f64>()
        && n.is_finite()
        && q.contains(['.', 'e', 'E'])
    {
        return (QueryKind::Number, Value::Float(n));
    } else if date(q) {
        QueryKind::Date
    } else {
        QueryKind::Text
    };
    (kind, Value::Text(q.into()))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Matches {
    None,
    Exact,
    PrefixAndExact,
}

// Compatibility is shared by planning both search phases.
fn compatible(kind: QueryKind, col: &Column) -> Matches {
    use Family as F;
    use Semantic as S;
    match (kind, col.semantic, family(&col.sql_type)) {
        (QueryKind::Email, S::Email, F::Text)
        | (QueryKind::Uuid, S::Uuid | S::Id, F::Text | F::Uuid)
        | (QueryKind::Date, S::Date | S::Datetime, F::Text | F::Date | F::Datetime)
        | (
            QueryKind::Integer,
            S::Id | S::Number | S::Money | S::Latitude | S::Longitude | S::Boolean,
            F::Integer | F::Boolean,
        )
        | (
            QueryKind::Integer | QueryKind::Number,
            S::Number | S::Money | S::Latitude | S::Longitude,
            F::Decimal | F::Money | F::Float,
        )
        | (QueryKind::Text, S::Id | S::Phone | S::Url, F::Text) => Matches::Exact,
        (QueryKind::Text, S::Name | S::Email | S::Text | S::Status | S::Other, F::Text) => {
            Matches::PrefixAndExact
        }
        _ => Matches::None,
    }
}

#[derive(Debug, Serialize)]
pub struct SearchResult {
    pub query_kind: QueryKind,
    pub hits: Vec<Hit>,
    pub searched: usize,
    pub truncated: bool,
    pub elapsed_ms: u128,
    pub errors: Vec<ColumnError>,
}
#[derive(Debug, Serialize)]
pub struct Hit {
    pub entity: String,
    pub column: String,
    pub row: RowRef,
}
#[derive(Debug, Serialize)]
pub struct ColumnError {
    pub entity: String,
    pub column: String,
    pub message: &'static str,
}

struct ColumnSearch<'a> {
    source: &'a Source,
    entity: &'a Entity,
    column: &'a Column,
    matches: Matches,
    exact_values: std::collections::HashSet<String>,
    exact_count: u32,
}

impl ColumnSearch<'_> {
    async fn execute(
        &self,
        predicate: Predicate,
        limit: u32,
    ) -> Result<Vec<crate::source::Row>, SourceError> {
        // LIKE can stop at an embedded NUL and match an unrelated shorter value.
        if matches!(&predicate, Predicate::Prefix(_, text) if text.contains('\0')) {
            return Err(SourceError::Query(crate::source::DatabaseErrorKind::Other));
        }
        let columns = self.entity.columns.iter().map(|c| c.name.clone()).collect();
        let query = ReadQuery::rows(&self.entity.schema, &self.entity.table, columns, limit)
            .filter(predicate);
        self.source.execute(&query).await
    }
}

pub async fn search(
    sources: &[(&Source, &Schema)],
    q: &str,
    limit: Option<u32>,
) -> Result<SearchResult, EmptyQuery> {
    let start = Instant::now();
    let q = q.trim();
    if q.is_empty() {
        return Err(EmptyQuery);
    }
    let (kind, bound) = classify(q);
    let limit = limit.unwrap_or(50).min(500);
    let mut result = SearchResult {
        query_kind: kind,
        hits: Vec::new(),
        searched: 0,
        truncated: false,
        elapsed_ms: 0,
        errors: Vec::new(),
    };
    let mut exact = Vec::new();
    for &(source, schema) in sources {
        for entity in &schema.entities {
            for col in &entity.columns {
                let matches = compatible(kind, col);
                if matches != Matches::None {
                    exact.push(ColumnSearch {
                        source,
                        entity,
                        column: col,
                        matches,
                        exact_count: 0,
                        exact_values: Default::default(),
                    });
                }
            }
        }
    }
    for prefix in [false, true] {
        if prefix {
            exact.retain(|job| job.matches == Matches::PrefixAndExact);
        }
        for batch in exact.chunks_mut(crate::source::POOL_SIZE as usize) {
            let remaining = limit - result.hits.len() as u32;
            if remaining == 0 {
                break;
            }
            if !prefix {
                result.searched += batch.len();
            }
            let queries = batch.iter().map(|job| {
                let name = job.column.name.clone();
                if prefix {
                    // Up to exact_count returned rows can overlap the first phase.
                    job.execute(
                        Predicate::Prefix(name, q.into()),
                        remaining + job.exact_count,
                    )
                } else {
                    job.execute(Predicate::Equal(name, bound.clone()), remaining)
                }
            });
            let outcomes = join_all(queries).await;
            for (job, outcome) in batch.iter_mut().zip(outcomes) {
                match outcome {
                    Ok(rows) => {
                        for row in rows {
                            if result.hits.len() == limit as usize {
                                break;
                            }
                            let row = RowRef::from_row(job.entity, row);
                            if job.matches == Matches::PrefixAndExact
                                && let Some(s) = row.row[&job.column.name].as_str()
                            {
                                if prefix && job.exact_values.contains(s) {
                                    continue;
                                }
                                if !prefix {
                                    job.exact_values.insert(s.to_owned());
                                    job.exact_count += 1;
                                }
                            }
                            result.hits.push(Hit {
                                entity: job.entity.id.clone(),
                                column: job.column.name.clone(),
                                row,
                            });
                        }
                    }
                    Err(e) => {
                        job.matches = Matches::None;
                        result.errors.push(ColumnError {
                            entity: job.entity.id.clone(),
                            column: job.column.name.clone(),
                            message: if e == SourceError::Timeout {
                                "query timed out"
                            } else {
                                "query failed"
                            },
                        });
                    }
                }
            }
        }
    }
    result.truncated = result.hits.len() == limit as usize;
    result.elapsed_ms = start.elapsed().as_millis();
    Ok(result)
}

#[cfg(test)]
mod tests;
