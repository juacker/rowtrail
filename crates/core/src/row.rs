//! Shared API representation of a complete result row.
use crate::{
    infer::{Family, family},
    query::Value,
    schema::Entity,
    source::Row,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::Serialize;
use serde_json::{Map, Value as Json, json};

#[derive(Debug, Serialize)]
pub struct RowRef {
    pub entity: String,
    pub key: Option<Map<String, Json>>,
    pub label: String,
    pub row: Map<String, Json>,
}

fn cell(value: Value, ty: Family) -> Json {
    match value {
        Value::Null => Json::Null,
        Value::Integer(i) if i.unsigned_abs() > 1 << 53 || ty == Family::Decimal => {
            i.to_string().into()
        }
        Value::Integer(i) => i.into(),
        Value::Float(x) if ty == Family::Decimal => x.to_string().into(),
        Value::Float(x) => x.into(),
        Value::Text(s) if ty == Family::Json => serde_json::from_str(&s).unwrap_or(Json::String(s)),
        Value::Text(mut s) => {
            if ty == Family::Datetime && s.as_bytes().get(10) == Some(&b' ') {
                s.replace_range(10..11, "T");
            }
            s.into()
        }
        Value::Bytes(b) => {
            json!({"$bytes": STANDARD.encode(&b[..b.len().min(64)]), "len": b.len()})
        }
    }
}

impl RowRef {
    /// Assemble a row projected in schema column order.
    pub fn from_row(entity: &Entity, values: Row) -> Self {
        let row: Map<_, _> = values
            .into_iter()
            .zip(&entity.columns)
            .map(|((name, value), col)| (name, cell(value, family(&col.sql_type))))
            .collect();
        let key = [&entity.primary_key, &entity.unique_key]
            .into_iter()
            .filter(|cols| !cols.is_empty())
            .find_map(|cols| {
                cols.iter()
                    .map(|name| {
                        Some((
                            name.clone(),
                            row.get(name).filter(|v| !v.is_null())?.clone(),
                        ))
                    })
                    .collect()
            });
        let label = entity
            .label_column
            .as_ref()
            .and_then(|c| row.get(c))
            .and_then(|v| match v {
                Json::String(s) => Some(s.clone()),
                Json::Number(_) | Json::Bool(_) => Some(v.to_string()),
                _ => None,
            })
            .unwrap_or_else(|| entity.display_name.clone());
        Self {
            entity: entity.id.clone(),
            key,
            label,
            row,
        }
    }
}
