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

const MAX_EXACT_INTEGER: u64 = 1 << 53;
pub(crate) const BLOB_PREVIEW: usize = 64;

// Validate before quoting integer tokens so malformed JSON stays stored text.
fn json_cell(text: String) -> Json {
    if serde_json::from_str::<serde::de::IgnoredAny>(&text).is_err() {
        return Json::String(text);
    }
    let bytes = text.as_bytes();
    let mut rewritten = String::new();
    let mut copied = 0;
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => {
                i += 1;
                while bytes[i] != b'"' {
                    i += if bytes[i] == b'\\' { 2 } else { 1 };
                }
                i += 1;
            }
            b'-' | b'0'..=b'9' => {
                let start = i;
                i += 1;
                while bytes
                    .get(i)
                    .is_some_and(|b| matches!(b, b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-'))
                {
                    i += 1;
                }
                let token = &text[start..i];
                if !token.contains(['.', 'e', 'E'])
                    && token
                        .trim_start_matches('-')
                        .parse::<u64>()
                        .map_or(true, |n| n > MAX_EXACT_INTEGER)
                {
                    rewritten.push_str(&text[copied..start]);
                    rewritten.push('"');
                    rewritten.push_str(token);
                    rewritten.push('"');
                    copied = i;
                }
            }
            _ => i += 1,
        }
    }
    let input = if copied == 0 {
        &text
    } else {
        rewritten.push_str(&text[copied..]);
        &rewritten
    };
    serde_json::from_str(input).unwrap_or(Json::String(text))
}

fn cell(value: Value, ty: Family) -> Json {
    match value {
        Value::Null => Json::Null,
        Value::Integer(i) if !exact_integer(i) || ty == Family::Decimal => i.to_string().into(),
        Value::Integer(i) => i.into(),
        Value::Float(x) if x.is_infinite() && matches!(ty, Family::Float | Family::Decimal) => {
            if x.is_sign_negative() {
                "-Infinity"
            } else {
                "Infinity"
            }
            .into()
        }
        Value::Float(x) if ty == Family::Decimal => x.to_string().into(),
        Value::Float(x) => x.into(),
        Value::Text(s) if ty == Family::Json => json_cell(s),
        Value::Text(mut s) => {
            if ty == Family::Datetime && crate::datetime::timestamp(&s) {
                s.replace_range(10..11, "T");
            }
            s.into()
        }
        Value::Bytes(b) | Value::NonUtf8Text(b) => {
            json!({"$bytes": STANDARD.encode(&b[..b.len().min(BLOB_PREVIEW)]), "len": b.len()})
        }
    }
}

/// Whether a browser's double holds the integer exactly. Larger integers serialize as strings.
pub(crate) fn exact_integer(i: i64) -> bool {
    i.unsigned_abs() <= MAX_EXACT_INTEGER
}

/// The key emitted for a row: the primary key, or the unique key used in its place. Text in
/// either that may not bind back to its stored value leaves the row without a key.
pub(crate) fn row_key(entity: &Entity, values: &Row) -> Option<Map<String, Json>> {
    let value = |name: &String| values.iter().find(|(column, _)| column == name);
    let unbindable = |value: &Value| match value {
        Value::NonUtf8Text(_) => true,
        // SQLite converts a surrogate unit and the unit after it into one supplementary
        // character even when they are not a valid pair, so distinct keys can read back equal.
        Value::Text(text) => entity.utf16_text && text.chars().any(|c| c > '\u{FFFF}'),
        _ => false,
    };
    for columns in [&entity.primary_key, &entity.unique_key] {
        if columns
            .iter()
            .any(|name| value(name).is_some_and(|(_, v)| unbindable(v)))
        {
            return None;
        }
        let mut key = Map::new();
        for name in columns {
            let (Some((_, value)), Some(column)) =
                (value(name), entity.columns.iter().find(|c| &c.name == name))
            else {
                break;
            };
            match value {
                Value::Null => break,
                Value::Float(x) if !x.is_finite() => break,
                Value::Bytes(b) if b.len() > BLOB_PREVIEW => break,
                _ => {}
            }
            let component = cell(value.clone(), Family::Other);
            if column.mixed_integer_text_storage
                && let Some(s) = component.as_str()
                && let Ok(i) = s.parse::<i64>()
                && !exact_integer(i)
                && i.to_string() == s
            {
                break;
            }
            key.insert(name.clone(), component);
        }
        if !columns.is_empty() && key.len() == columns.len() {
            return Some(key);
        }
    }
    None
}

impl RowRef {
    /// Assemble the projected columns of a row.
    pub fn from_row(entity: &Entity, values: Row) -> Self {
        let columns: HashMap<_, _> = entity
            .columns
            .iter()
            .map(|col| (col.name.as_str(), col))
            .collect();
        let key = row_key(entity, &values);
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
