//! Row lookup by key and traversal of the relations of one row.
use crate::{
    query::{Direction as Order, Join, Predicate, ReadQuery, Value},
    row::{BLOB_PREVIEW, RowRef, exact_integer, row_key},
    schema::{Entity, Relation, RelationEnd, RelationKind, Schema},
    source::{DatabaseErrorKind, POOL_SIZE, Row, Source, SourceError},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use futures_util::future::{join, join_all};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value as Json};

pub const DEFAULT_RELATED_LIMIT: u32 = 25;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    /// The row holds the referencing columns (the relation's `from` side).
    Outgoing,
    /// Other rows reference this row (the relation's `to` side).
    Incoming,
}

#[derive(Debug, Serialize)]
pub struct NeighborGroup {
    pub relation: String,
    pub direction: Direction,
    pub target_entity: String,
    /// Exact count, or -1 when counting timed out.
    pub count: i64,
}

#[derive(Debug, Serialize)]
pub struct Neighbors {
    pub groups: Vec<NeighborGroup>,
}

#[derive(Debug, Serialize)]
pub struct Related {
    pub rows: Vec<RowRef>,
    /// Exact count, or -1 when unknown.
    pub total: i64,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Page {
    /// Defaults to 25; values above 1000 are capped at 1000.
    pub limit: Option<u32>,
    pub offset: u32,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum ExploreError {
    #[error("unknown entity")]
    UnknownEntity,
    #[error("unknown relation for this entity and direction")]
    UnknownRelation,
    #[error("navigation unavailable for this relation")]
    NavigationUnavailable,
    #[error("key does not match the entity's key columns and values")]
    InvalidKey,
    #[error("limit must be positive")]
    InvalidLimit,
    #[error(transparent)]
    Source(#[from] SourceError),
}

fn entity_by_id<'a>(schema: &'a Schema, id: &str) -> Result<&'a Entity, ExploreError> {
    schema
        .entities
        .iter()
        .find(|e| e.id == id)
        .ok_or(ExploreError::UnknownEntity)
}

// Inverse of the row key serialization in `row.rs`. A browser holds every number as a double and
// writes a whole one without a fraction, so a number only an emitted REAL can produce binds as REAL.
fn key_value(json: &Json) -> Option<Value> {
    match json {
        Json::Number(n) => match n.as_i64() {
            Some(i) if exact_integer(i) => Some(Value::Integer(i)),
            _ => n.as_f64().map(Value::Float),
        },
        Json::String(s) => Some(Value::Text(s.clone())),
        Json::Object(o) if o.len() == 2 => {
            let bytes = STANDARD.decode(o.get("$bytes")?.as_str()?).ok()?;
            (bytes.len() <= BLOB_PREVIEW && o.get("len")?.as_u64()? == bytes.len() as u64)
                .then_some(Value::Bytes(bytes))
        }
        _ => None,
    }
}

// Numbers compare as the doubles a browser holds.
fn same_key(emitted: &Map<String, Json>, requested: &Map<String, Json>) -> bool {
    emitted.len() == requested.len()
        && emitted.iter().all(|(name, a)| {
            requested.get(name).is_some_and(|b| match (a, b) {
                (Json::Number(a), Json::Number(b)) => a.as_f64() == b.as_f64(),
                _ => a == b,
            })
        })
}

/// The row whose emitted key is `key`, with the columns of that key.
async fn find<'e>(
    source: &Source,
    entity: &'e Entity,
    key: &Map<String, Json>,
) -> Result<Option<(Row, &'e [String])>, ExploreError> {
    let columns = [&entity.primary_key, &entity.unique_key]
        .into_iter()
        .find(|cols| {
            !cols.is_empty() && cols.len() == key.len() && cols.iter().all(|c| key.contains_key(c))
        })
        .ok_or(ExploreError::InvalidKey)?;
    let mut query = ReadQuery::rows(&entity.schema, &entity.table, all_columns(entity), 1);
    for name in columns {
        let value = key_value(&key[name]).ok_or(ExploreError::InvalidKey)?;
        query = query.filter(Predicate::Identical(name.clone(), value));
    }
    let row = source.execute(&query).await?.pop();
    Ok(row
        .filter(|row| row_key(entity, row).is_some_and(|emitted| same_key(&emitted, key)))
        .map(|row| (row, columns.as_slice())))
}

fn all_columns(entity: &Entity) -> Vec<String> {
    entity.columns.iter().map(|c| c.name.clone()).collect()
}

/// Read the row identified by `key`, or `None` if no row matches.
pub async fn row(
    source: &Source,
    schema: &Schema,
    entity_id: &str,
    key: &Map<String, Json>,
) -> Result<Option<RowRef>, ExploreError> {
    let entity = entity_by_id(schema, entity_id)?;
    Ok(find(source, entity, key)
        .await?
        .map(|(values, _)| RowRef::from_row(entity, values)))
}

fn ends(relation: &Relation, direction: Direction) -> (&RelationEnd, &RelationEnd) {
    match direction {
        Direction::Outgoing => (&relation.from, &relation.to),
        Direction::Incoming => (&relation.to, &relation.from),
    }
}

struct Traversal<'a> {
    relation: &'a Relation,
    direction: Direction,
    target: &'a Entity,
    join: Join,
}

impl<'a> Traversal<'a> {
    fn new(
        schema: &'a Schema,
        entity: &Entity,
        (values, key): (&Row, &[String]),
        relation: &'a Relation,
        direction: Direction,
    ) -> Result<Self, ExploreError> {
        let (here, there) = ends(relation, direction);
        let join = Join {
            schema: entity.schema.clone(),
            table: entity.table.clone(),
            columns: there
                .columns
                .iter()
                .cloned()
                .zip(here.columns.iter().cloned())
                .collect(),
            joined_left: direction == Direction::Incoming,
            exact: relation.kind == RelationKind::Inferred,
            key: key
                .iter()
                .map(|name| {
                    let value = cell_of(values, name).ok_or(ExploreError::InvalidKey)?;
                    Ok(Predicate::Identical(name.clone(), value.clone()))
                })
                .collect::<Result<_, ExploreError>>()?,
        };
        Ok(Self {
            relation,
            direction,
            target: entity_by_id(schema, &there.entity)?,
            join,
        })
    }

    async fn total(
        &self,
        source: &Source,
        read: &impl AsyncFn(&Source, &ReadQuery) -> Result<Vec<Row>, SourceError>,
    ) -> Result<i64, SourceError> {
        let query =
            ReadQuery::count(&self.target.schema, &self.target.table).join(self.join.clone());
        match read(source, &query).await {
            Ok(rows) => match rows.first().and_then(|row| row.first()) {
                Some((_, Value::Integer(n))) => Ok(*n),
                _ => Err(SourceError::Query(DatabaseErrorKind::Other)),
            },
            Err(SourceError::Timeout) => Ok(-1),
            Err(e) => Err(e),
        }
    }
}

fn cell_of<'r>(values: &'r Row, column: &str) -> Option<&'r Value> {
    values
        .iter()
        .find(|(name, _)| name == column)
        .map(|(_, v)| v)
}

/// Count the rows on the other side of every relation touching the row identified by `key`.
pub async fn neighbors(
    source: &Source,
    schema: &Schema,
    entity_id: &str,
    key: &Map<String, Json>,
) -> Result<Option<Neighbors>, ExploreError> {
    neighbors_with(source, schema, entity_id, key, Source::execute).await
}

async fn neighbors_with(
    source: &Source,
    schema: &Schema,
    entity_id: &str,
    key: &Map<String, Json>,
    read: impl AsyncFn(&Source, &ReadQuery) -> Result<Vec<Row>, SourceError>,
) -> Result<Option<Neighbors>, ExploreError> {
    let entity = entity_by_id(schema, entity_id)?;
    let Some((values, key)) = find(source, entity, key).await? else {
        return Ok(None);
    };
    let traversals = schema
        .relations
        .iter()
        .filter(|r| r.navigable)
        .flat_map(|r| [(r, Direction::Outgoing), (r, Direction::Incoming)])
        .filter(|(r, d)| ends(r, *d).0.entity == entity.id)
        .map(|(r, d)| Traversal::new(schema, entity, (&values, key), r, d))
        .collect::<Result<Vec<_>, _>>()?;
    let mut groups = Vec::with_capacity(traversals.len());
    // Each read's timeout includes its wait for a connection, so never queue more than the pool.
    for batch in traversals.chunks(POOL_SIZE as usize) {
        let counts = join_all(batch.iter().map(|t| t.total(source, &read))).await;
        for (t, count) in batch.iter().zip(counts) {
            groups.push(NeighborGroup {
                relation: t.relation.id.clone(),
                direction: t.direction,
                target_entity: t.target.id.clone(),
                count: count?,
            });
        }
    }
    Ok(Some(Neighbors { groups }))
}

/// Read one page of the rows related to the row identified by `key` through `relation`.
pub async fn related(
    source: &Source,
    schema: &Schema,
    entity_id: &str,
    key: &Map<String, Json>,
    relation_id: &str,
    direction: Direction,
    page: Page,
) -> Result<Option<Related>, ExploreError> {
    related_with(
        source,
        schema,
        (entity_id, key),
        (relation_id, direction),
        page,
        Source::execute,
    )
    .await
}

async fn related_with(
    source: &Source,
    schema: &Schema,
    (entity_id, key): (&str, &Map<String, Json>),
    (relation_id, direction): (&str, Direction),
    page: Page,
    read: impl AsyncFn(&Source, &ReadQuery) -> Result<Vec<Row>, SourceError>,
) -> Result<Option<Related>, ExploreError> {
    let entity = entity_by_id(schema, entity_id)?;
    let relation = schema
        .relations
        .iter()
        .find(|r| r.id == relation_id && ends(r, direction).0.entity == entity.id)
        .ok_or(ExploreError::UnknownRelation)?;
    if !relation.navigable {
        return Err(ExploreError::NavigationUnavailable);
    }
    let limit = page.limit.unwrap_or(DEFAULT_RELATED_LIMIT);
    if limit == 0 {
        return Err(ExploreError::InvalidLimit);
    }
    let Some((values, key)) = find(source, entity, key).await? else {
        return Ok(None);
    };
    let traversal = Traversal::new(schema, entity, (&values, key), relation, direction)?;
    let target = traversal.target;
    // A total order keeps pages from overlapping. Rows can share a NULL primary key, so a nullable
    // or missing one is followed by the unique key, or by every column without one.
    let mut order = target.primary_key.clone();
    let nullable = target
        .columns
        .iter()
        .any(|c| c.nullable && order.contains(&c.name));
    if order.is_empty() || nullable {
        let rest = if target.unique_key.is_empty() {
            all_columns(target)
        } else {
            target.unique_key.clone()
        };
        let rest: Vec<_> = rest.into_iter().filter(|c| !order.contains(c)).collect();
        order.extend(rest);
    }
    let mut rows = ReadQuery::rows(&target.schema, &target.table, all_columns(target), limit)
        .offset(page.offset);
    for column in &order {
        rows = rows.order_by(column, Order::Asc);
    }
    let rows = rows.join(traversal.join.clone());
    let (rows, total) = join(read(source, &rows), traversal.total(source, &read)).await;
    Ok(Some(Related {
        rows: rows?
            .into_iter()
            .map(|values| RowRef::from_row(target, values))
            .collect(),
        total: total?,
    }))
}

#[cfg(test)]
mod tests;
