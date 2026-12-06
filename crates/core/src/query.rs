//! Structured reads. Identifiers are quoted and all data and pagination values are bound.
pub(crate) mod sqlite_catalog;

use crate::source::Engine;

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Null,
    Integer(i64),
    Float(f64),
    Text(String),
    Bytes(Vec<u8>),
    /// Stored text that is not valid UTF-8. It cannot be bound as a parameter.
    NonUtf8Text(Vec<u8>),
}

pub const MAX_ROWS: u32 = 1000;
#[derive(Clone, Copy)]
pub enum Direction {
    Asc,
    Desc,
}
#[derive(Clone)]
pub enum Predicate {
    Equal(String, Value),
    Prefix(String, String),
    DatetimePrefix(String, String),
}

pub struct ReadQuery {
    schema: String,
    table: String,
    selection: Selection,
    predicates: Vec<Predicate>,
}
enum Selection {
    Count,
    Rows {
        columns: Vec<String>,
        limit: u32,
        offset: u32,
        order: Vec<(String, Direction)>,
    },
}

impl ReadQuery {
    /// Empty columns select all columns. The limit is capped at MAX_ROWS.
    pub fn rows(schema: &str, table: &str, columns: Vec<String>, limit: u32) -> Self {
        Self {
            schema: schema.into(),
            table: table.into(),
            predicates: vec![],
            selection: Selection::Rows {
                columns,
                limit: limit.min(MAX_ROWS),
                offset: 0,
                order: vec![],
            },
        }
    }
    pub fn count(schema: &str, table: &str) -> Self {
        Self {
            schema: schema.into(),
            table: table.into(),
            predicates: vec![],
            selection: Selection::Count,
        }
    }
    /// Multiple predicates, including the components of a composite key, are ANDed.
    pub fn filter(mut self, predicate: Predicate) -> Self {
        self.predicates.push(predicate);
        self
    }
    pub fn order_by(mut self, column: &str, direction: Direction) -> Self {
        if let Selection::Rows { order, .. } = &mut self.selection {
            order.push((column.into(), direction));
        }
        self
    }
    pub fn offset(mut self, value: u32) -> Self {
        if let Selection::Rows { offset, .. } = &mut self.selection {
            *offset = value;
        }
        self
    }

    pub fn render(&self, engine: Engine) -> (String, Vec<Value>) {
        let quote = |name: &str| {
            let (open, close) = match engine {
                Engine::Sqlite | Engine::Mysql => ('`', '`'),
                Engine::Mssql => ('[', ']'),
                Engine::Postgres => ('"', '"'),
            };
            format!(
                "{open}{}{close}",
                name.replace(close, &format!("{close}{close}"))
            )
        };
        let mut values = Vec::new();
        let mut bind = |value| {
            values.push(value);
            match engine {
                Engine::Postgres => format!("${}", values.len()),
                Engine::Mssql => format!("@P{}", values.len()),
                _ => "?".into(),
            }
        };
        let (projection, limit, offset, order) = match &self.selection {
            Selection::Count => ("COUNT(*)".into(), 1, 0, &[][..]),
            Selection::Rows {
                columns,
                limit,
                offset,
                order,
            } => (
                if columns.is_empty() {
                    "*".into()
                } else {
                    columns
                        .iter()
                        .map(|c| quote(c))
                        .collect::<Vec<_>>()
                        .join(", ")
                },
                *limit,
                *offset,
                order.as_slice(),
            ),
        };
        let mssql = engine == Engine::Mssql;
        let fetch_page = mssql && offset > 0 && limit > 0;
        let top = if mssql && !fetch_page {
            format!("TOP ({}) ", bind(Value::Integer(limit.into())))
        } else {
            String::new()
        };
        let mut sql = format!(
            "SELECT {top}{projection} FROM {}.{}",
            quote(&self.schema),
            quote(&self.table)
        );
        for (i, p) in self.predicates.iter().enumerate() {
            sql.push_str(if i == 0 { " WHERE " } else { " AND " });
            match p {
                Predicate::Equal(column, Value::Null) => {
                    sql.push_str(&format!("{} IS NULL", quote(column)))
                }
                Predicate::Equal(column, value) => {
                    sql.push_str(&format!("{} = {}", quote(column), bind(value.clone())))
                }
                Predicate::Prefix(column, text) | Predicate::DatetimePrefix(column, text) => {
                    if engine == Engine::Sqlite && matches!(p, Predicate::DatetimePrefix(..)) {
                        sql.push_str(&format!("typeof({}) = 'text' AND ", quote(column)));
                    }
                    let mut pattern = String::new();
                    for c in text.chars() {
                        if matches!(c, '%' | '_' | '!') || (mssql && c == '[') {
                            pattern.push('!');
                        }
                        pattern.push(c);
                    }
                    pattern.push('%');
                    sql.push_str(&format!(
                        "LOWER({}) LIKE LOWER({}) ESCAPE '!'",
                        quote(column),
                        bind(Value::Text(pattern))
                    ));
                }
            }
        }
        if !order.is_empty() {
            sql.push_str(" ORDER BY ");
            sql.push_str(
                &order
                    .iter()
                    .map(|(c, d)| {
                        format!(
                            "{} {}",
                            quote(c),
                            match d {
                                Direction::Asc => "ASC",
                                Direction::Desc => "DESC",
                            }
                        )
                    })
                    .collect::<Vec<_>>()
                    .join(", "),
            );
        } else if fetch_page {
            sql.push_str(" ORDER BY (SELECT NULL)");
        }
        if fetch_page {
            sql.push_str(&format!(
                " OFFSET {} ROWS FETCH NEXT {} ROWS ONLY",
                bind(Value::Integer(offset.into())),
                bind(Value::Integer(limit.into()))
            ));
        }
        if !mssql {
            sql.push_str(&format!(" LIMIT {}", bind(Value::Integer(limit.into()))));
            if offset > 0 {
                sql.push_str(&format!(" OFFSET {}", bind(Value::Integer(offset.into()))));
            }
        }
        (sql, values)
    }
}
