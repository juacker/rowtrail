//! Catalog metadata and the public schema returned by the API.

use serde::Serialize;

#[derive(Debug, Clone)]
pub struct RawColumn {
    pub mixed_integer_text_storage: bool,
    pub name: String,
    pub sql_type: String,
    pub nullable: bool,
}

#[derive(Debug, Clone)]
pub struct RawForeignKey {
    pub columns: Vec<String>,
    pub target_schema: String,
    pub target_table: String,
    pub target_columns: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct RawTable {
    pub schema: String,
    pub name: String,
    pub columns: Vec<RawColumn>,
    /// Declared columns in key order. Empty for tables with only an implicit rowid.
    pub primary_key: Vec<String>,
    pub unique_constraints: Vec<Vec<String>>,
    pub foreign_keys: Vec<RawForeignKey>,
    pub row_estimate: Option<u64>,
    /// The database stores text as UTF-16, which is read back converted to UTF-8.
    pub utf16_text: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Semantic {
    Id,
    Email,
    Url,
    Uuid,
    Datetime,
    Date,
    Money,
    Latitude,
    Longitude,
    Phone,
    Boolean,
    Status,
    Name,
    Text,
    Number,
    Json,
    Binary,
    Other,
}

#[derive(Debug, Clone, Serialize)]
pub struct Column {
    #[serde(skip)]
    pub(crate) mixed_integer_text_storage: bool,
    pub name: String,
    pub sql_type: String,
    pub nullable: bool,
    pub is_pk: bool,
    pub semantic: Semantic,
}

#[derive(Debug, Clone, Serialize)]
pub struct Entity {
    pub id: String,
    pub connection_id: String,
    pub schema: String,
    pub table: String,
    pub display_name: String,
    pub columns: Vec<Column>,
    pub primary_key: Vec<String>,
    #[serde(skip)]
    pub(crate) unique_key: Vec<String>,
    pub label_column: Option<String>,
    pub row_estimate: Option<u64>,
    #[serde(skip)]
    pub(crate) utf16_text: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct RelationEnd {
    pub entity: String,
    pub columns: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RelationKind {
    Fk,
    Inferred,
}

#[derive(Debug, Clone, Serialize)]
pub struct Relation {
    pub id: String,
    pub from: RelationEnd,
    pub to: RelationEnd,
    pub kind: RelationKind,
    pub navigable: bool,
    pub confidence: f64,
    pub name: String,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Schema {
    pub entities: Vec<Entity>,
    pub relations: Vec<Relation>,
}
