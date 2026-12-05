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
use std::collections::HashMap;

#[derive(Debug, Serialize)]
pub struct RowRef {
    pub entity: String,
    pub key: Option<Map<String, Json>>,
    pub label: String,
    pub row: Map<String, Json>,
}

fn timestamp_prefix(text: &str) -> bool {
    let Some(prefix) = text.as_bytes().get(..12) else {
        return false;
    };
    prefix.iter().enumerate().all(|(i, b)| match i {
        4 | 7 => *b == b'-',
        10 => *b == b' ',
        _ => b.is_ascii_digit(),
    })
}

const MAX_EXACT_INTEGER: u64 = 1 << 53;

fn cell(value: Value, ty: Family) -> Json {
    match value {
        Value::Null => Json::Null,
        Value::Integer(i) if i.unsigned_abs() > MAX_EXACT_INTEGER || ty == Family::Decimal => {
            i.to_string().into()
        }
        Value::Integer(i) => i.into(),
        Value::Float(x) if ty == Family::Decimal => x.to_string().into(),
        Value::Float(x) => x.into(),
        Value::Text(s) if ty == Family::Json => serde_json::from_str(&s).unwrap_or(Json::String(s)),
        Value::Text(mut s) => {
            if ty == Family::Datetime && timestamp_prefix(&s) {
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
    /// Assemble the projected columns of a row.
    pub fn from_row(entity: &Entity, values: Row) -> Self {
        let columns: HashMap<_, _> = entity
            .columns
            .iter()
            .map(|col| (col.name.as_str(), col))
            .collect();
        let key = [&entity.primary_key, &entity.unique_key]
            .into_iter()
            .filter(|cols| !cols.is_empty())
            .find_map(|cols| {
                cols.iter()
                    .map(|name| {
                        let (_, value) = values.iter().find(|(column, _)| column == name)?;
                        let column = columns.get(name.as_str())?;
                        let component = cell(value.clone(), Family::Other);
                        if column.mixed_integer_text_storage
                            && let Some(s) = component.as_str()
                            && let Ok(i) = s.parse::<i64>()
                            && i.unsigned_abs() > MAX_EXACT_INTEGER
                            && i.to_string() == s
                        {
                            return None;
                        }
                        (!component.is_null()).then(|| (name.clone(), component))
                    })
                    .collect()
            });
        let row: Map<_, _> = values
            .into_iter()
            .map(|(name, value)| {
                let ty = columns
                    .get(name.as_str())
                    .map_or(Family::Other, |col| family(&col.sql_type));
                (name, cell(value, ty))
            })
            .collect();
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
