//! Turn one connection's catalog into the API schema without reading row values.

use std::collections::{BTreeMap, HashMap};
use std::fmt::Write;

use crate::schema::*;

fn words(name: &str) -> String {
    let mut result = String::new();
    let mut prev = None::<char>;
    let mut chars = name.chars().peekable();
    while let Some(c) = chars.next() {
        if c.is_alphanumeric() {
            let capital_boundary = c.is_uppercase()
                && (prev.is_some_and(char::is_lowercase)
                    || (prev.is_some_and(char::is_uppercase)
                        && chars.peek().is_some_and(|c| c.is_lowercase())));
            if !result.is_empty()
                && (capital_boundary || prev.is_some_and(|p| !p.is_alphanumeric()))
            {
                result.push(' ');
            }
            result.extend(c.to_lowercase());
        }
        prev = Some(c);
    }
    result
}

fn display_name(name: &str) -> String {
    let words = words(name);
    let mut chars = words.chars();
    match chars.next() {
        Some(c) => c.to_uppercase().collect::<String>() + chars.as_str(),
        None => name.to_owned(),
    }
}

fn plural(stem: &str) -> String {
    let (prefix, noun) = stem
        .rsplit_once(' ')
        .map_or(("", stem), |(p, n)| (&stem[..p.len() + 1], n));
    let plural = match noun {
        "person" => "people".into(),
        "child" => "children".into(),
        "man" => "men".into(),
        "woman" => "women".into(),
        _ if noun.ends_with('y')
            && noun
                .strip_suffix('y')
                .and_then(|s| s.chars().last())
                .is_some_and(|c| !"aeiou".contains(c)) =>
        {
            format!("{}ies", &noun[..noun.len() - 1])
        }
        _ if noun.ends_with(['s', 'x', 'z']) || noun.ends_with("ch") || noun.ends_with("sh") => {
            format!("{noun}es")
        }
        _ => format!("{noun}s"),
    };
    format!("{prefix}{plural}")
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Family {
    Integer,
    Decimal,
    Float,
    Text,
    Uuid,
    Datetime,
    Date,
    Boolean,
    Json,
    Binary,
    Money,
    Other,
}

pub(crate) fn family(sql_type: &str) -> Family {
    let sql_type = sql_type.trim().to_ascii_uppercase();
    let base = sql_type.split(['(', ' ']).next().unwrap_or_default();
    match base {
        "INTEGER" | "INT" | "INT2" | "INT4" | "INT8" | "BIGINT" | "SMALLINT" | "TINYINT"
        | "MEDIUMINT" | "SERIAL" | "BIGSERIAL" => Family::Integer,
        "NUMERIC" | "DECIMAL" => Family::Decimal,
        "DOUBLE" | "FLOAT" | "REAL" => Family::Float,
        "CHAR" | "CHARACTER" | "NCHAR" | "VARCHAR" | "NVARCHAR" | "TEXT" | "CLOB" | "NTEXT" => {
            Family::Text
        }
        "UUID" | "UNIQUEIDENTIFIER" => Family::Uuid,
        "TIMESTAMP" | "TIMESTAMPTZ" | "DATETIME" | "DATETIME2" => Family::Datetime,
        "DATE" => Family::Date,
        "BOOL" | "BOOLEAN" | "BIT" => Family::Boolean,
        "JSON" | "JSONB" => Family::Json,
        "BLOB" | "BYTEA" | "BINARY" | "VARBINARY" => Family::Binary,
        "MONEY" | "SMALLMONEY" => Family::Money,
        _ => Family::Other,
    }
}

fn semantic(name: &str, ty: Family) -> Semantic {
    let last = name.split(' ').next_back().unwrap_or_default();
    match ty {
        Family::Uuid => Semantic::Uuid,
        Family::Datetime => Semantic::Datetime,
        Family::Date => Semantic::Date,
        Family::Boolean => Semantic::Boolean,
        Family::Json => Semantic::Json,
        Family::Binary => Semantic::Binary,
        Family::Money => Semantic::Money,
        Family::Other => Semantic::Other,
        Family::Integer | Family::Text if last == "id" => Semantic::Id,
        Family::Text => match last {
            "uuid" | "guid" => Semantic::Uuid,
            "email" => Semantic::Email,
            "url" | "website" => Semantic::Url,
            "datetime" | "timestamp" | "at" => Semantic::Datetime,
            "date" | "on" => Semantic::Date,
            "phone" | "telephone" | "mobile" => Semantic::Phone,
            "status" | "state" | "kind" => Semantic::Status,
            "username" | "name" => Semantic::Name,
            "json" => Semantic::Json,
            _ => Semantic::Text,
        },
        Family::Integer
            if name.starts_with("is ")
                || name.starts_with("has ")
                || matches!(name, "active" | "enabled") =>
        {
            Semantic::Boolean
        }
        Family::Integer | Family::Decimal | Family::Float => match last {
            "amount" | "price" | "cost" | "total" | "budget" | "balance" => Semantic::Money,
            "lat" | "latitude" => Semantic::Latitude,
            "longitude" | "lon" | "lng" => Semantic::Longitude,
            _ => Semantic::Number,
        },
    }
}

fn entity(connection: &str, table: &RawTable) -> Entity {
    let mut label = None;
    let mut columns = Vec::with_capacity(table.columns.len());
    for col in &table.columns {
        let ty = family(&col.sql_type);
        let name = words(&col.name);
        if ty == Family::Text
            && let Some(rank) = [
                "name",
                "full name",
                "display name",
                "title",
                "email",
                "username",
                "code",
                "sku",
                "subject",
            ]
            .iter()
            .position(|&n| n == name)
            && label.is_none_or(|(best, _)| rank < best)
        {
            label = Some((rank, &col.name));
        }
        columns.push(Column {
            mixed_integer_text_storage: col.mixed_integer_text_storage,
            name: col.name.clone(),
            sql_type: col.sql_type.clone(),
            nullable: col.nullable,
            is_pk: table.primary_key.contains(&col.name),
            semantic: semantic(&name, ty),
        });
    }
    Entity {
        id: entity_id(connection, &table.schema, &table.name),
        connection_id: connection.into(),
        schema: table.schema.clone(),
        table: table.name.clone(),
        display_name: display_name(&table.name),
        columns,
        primary_key: table.primary_key.clone(),
        unique_key: table
            .unique_constraints
            .iter()
            .filter(|key| {
                !key.is_empty()
                    && key
                        .iter()
                        .all(|name| table.columns.iter().any(|c| c.name == *name && !c.nullable))
            })
            .min_by_key(|key| (key.len(), *key))
            .cloned()
            .unwrap_or_default(),
        label_column: label.map(|(_, name)| name.clone()),
        row_estimate: table.row_estimate,
        utf16_text: table.utf16_text,
    }
}

fn escape(value: &str) -> String {
    let mut out = String::new();
    for c in value.chars() {
        if matches!(c, '%' | ':' | '.' | ',' | '-' | '>') {
            write!(out, "%{:02X}", c as u32).expect("writing to String");
        } else {
            out.push(c);
        }
    }
    out
}

/// `<connection>:<schema>.<table>`. ID components percent-escape the delimiter
/// characters `% : . , - >` so catalog names containing punctuation stay distinct.
pub fn entity_id(connection: &str, schema: &str, table: &str) -> String {
    format!(
        "{}:{}.{}",
        escape(connection),
        escape(schema),
        escape(table)
    )
}

struct Endpoint<'a> {
    schema: &'a str,
    table: &'a str,
    columns: &'a [String],
}

impl Endpoint<'_> {
    fn id_part(&self) -> String {
        let table = escape(self.table);
        let columns = self
            .columns
            .iter()
            .map(|s| escape(s))
            .collect::<Vec<_>>()
            .join(",");
        if self.schema == "main" {
            format!("{table}.{columns}")
        } else {
            format!("{}.{table}.{columns}", escape(self.schema))
        }
    }

    fn to_end(&self, connection: &str) -> RelationEnd {
        RelationEnd {
            entity: entity_id(connection, self.schema, self.table),
            columns: self.columns.to_vec(),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Affinity {
    Integer,
    Text,
    Blob,
    Real,
    Numeric,
}

// SQLite tests type-name substrings in order. An empty catalog type can represent
// either no declaration or an explicitly empty type name, which have different affinities.
fn sqlite_affinity(column: &RawColumn) -> Option<Affinity> {
    let ty = column.sql_type.to_ascii_uppercase();
    if ty.is_empty() {
        return None;
    }
    Some(if ty.contains("INT") {
        Affinity::Integer
    } else if ["CHAR", "CLOB", "TEXT"].iter().any(|s| ty.contains(s)) {
        Affinity::Text
    } else if ty.contains("BLOB") || (ty == "ANY" && column.mixed_integer_text_storage) {
        Affinity::Blob
    } else if ["REAL", "FLOA", "DOUB"].iter().any(|s| ty.contains(s)) {
        Affinity::Real
    } else {
        Affinity::Numeric
    })
}

fn relation(
    connection: &str,
    from: Endpoint<'_>,
    to: Endpoint<'_>,
    kind: RelationKind,
    navigable: bool,
) -> Relation {
    let (tag, confidence) = match kind {
        RelationKind::Fk => ("fk", 1.0),
        RelationKind::Inferred => ("inferred", 0.85),
    };
    Relation {
        id: format!(
            "{}:{tag}:{}->{}",
            escape(connection),
            from.id_part(),
            to.id_part()
        ),
        name: format!("{}.{} → {}", from.table, from.columns.join(", "), to.table),
        from: from.to_end(connection),
        to: to.to_end(connection),
        kind,
        navigable,
        confidence,
    }
}

/// Build the API schema from one connection's catalog. Relation IDs use
/// `<connection>:fk:<from>-><to>` or `:inferred:`. Each end is
/// `[schema.]table.column[,column...]` in constraint order, omitting only `main`.
/// Components use the same escaping as [`entity_id`].
pub fn infer_schema(connection: &str, tables: &[RawTable]) -> Schema {
    // Index only single-column candidate keys. Ambiguous normalized names have no target.
    let mut targets = HashMap::new();
    let mut affinities = HashMap::new();
    for table in tables {
        for col in &table.columns {
            if let Some(affinity) = sqlite_affinity(col) {
                affinities.insert(
                    (
                        table.schema.as_str(),
                        table.name.as_str(),
                        col.name.as_str(),
                    ),
                    affinity,
                );
            }
            if !col.name.eq_ignore_ascii_case("id") {
                continue;
            }
            let key = std::slice::from_ref(&col.name);
            if table.primary_key == key || table.unique_constraints.iter().any(|cols| cols == key) {
                targets
                    .entry((table.schema.as_str(), words(&table.name)))
                    .and_modify(|v| *v = None)
                    .or_insert(Some((table, col)));
            }
        }
    }
    let mut relations = BTreeMap::new();
    for table in tables {
        let from = |columns| Endpoint {
            schema: &table.schema,
            table: &table.name,
            columns,
        };
        for fk in &table.foreign_keys {
            let to = Endpoint {
                schema: &fk.target_schema,
                table: &fk.target_table,
                columns: &fk.target_columns,
            };
            let navigable = !fk.columns.is_empty()
                && fk.columns.len() == to.columns.len()
                && fk.columns.iter().zip(to.columns).all(|(child, parent)| {
                    let child = affinities.get(&(
                        table.schema.as_str(),
                        table.name.as_str(),
                        child.as_str(),
                    ));
                    let parent = affinities.get(&(to.schema, to.table, parent.as_str()));
                    child.is_some() && child == parent
                });
            let rel = relation(
                connection,
                from(&fk.columns),
                to,
                RelationKind::Fk,
                navigable,
            );
            relations.insert(rel.id.clone(), rel);
        }
        for col in &table.columns {
            let normalized = words(&col.name);
            let Some(stem) = normalized.strip_suffix(" id") else {
                continue;
            };
            let columns = std::slice::from_ref(&col.name);
            if table
                .foreign_keys
                .iter()
                .any(|fk| fk.columns.contains(&col.name))
            {
                continue;
            }
            let mut candidates = [stem.to_owned(), plural(stem)]
                .into_iter()
                .filter_map(|name| targets.get(&(table.schema.as_str(), name)));
            let Some(Some((target, id))) = candidates.next() else {
                continue;
            };
            let ty = family(&col.sql_type);
            if candidates.next().is_some()
                || (table.name == target.name && table.primary_key.contains(&col.name))
                || !matches!(
                    ty,
                    Family::Integer | Family::Text | Family::Uuid | Family::Decimal
                )
                || ty != family(&id.sql_type)
            {
                continue;
            }
            let to = Endpoint {
                schema: &target.schema,
                table: &target.name,
                columns: std::slice::from_ref(&id.name),
            };
            let rel = relation(
                connection,
                from(columns),
                to,
                RelationKind::Inferred,
                sqlite_affinity(col) == sqlite_affinity(id),
            );
            relations.insert(rel.id.clone(), rel);
        }
    }
    let mut entities: Vec<_> = tables
        .iter()
        .map(|table| entity(connection, table))
        .collect();
    entities.sort_by(|a, b| a.id.cmp(&b.id));
    Schema {
        entities,
        relations: relations.into_values().collect(),
    }
}

#[cfg(test)]
mod tests;
