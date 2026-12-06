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
    /// Equal, and also identical: on SQLite a scalar subquery has no collation, so text compares
    /// byte for byte even when the column's collation is looser than its key index.
    Identical(String, Value),
    /// Identical and of the same storage class: `lower` renders an integer and an equal real
    /// differently. Holds when a column still stores the value read earlier.
    Same(String, Value),
    Prefix(String, String),
    DatetimePrefix(String, String),
}

/// Restricts a read to rows related to the joined table's rows that match `key`, which are
/// predicates on the joined table.
#[derive(Clone)]
pub struct Join {
    pub schema: String,
    pub table: String,
    /// Pairs of read-table and joined-table columns that must be equal.
    pub columns: Vec<(String, String)>,
    /// Put the joined column on the left of each `=`, so its collation applies.
    pub joined_left: bool,
    pub key: Vec<Predicate>,
}

pub struct ReadQuery {
    schema: String,
    table: String,
    selection: Selection,
    predicates: Vec<Predicate>,
    join: Option<Join>,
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
            join: None,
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
            join: None,
            selection: Selection::Count,
        }
    }
    /// Multiple predicates, including the components of a composite key, are ANDed.
    pub fn filter(mut self, predicate: Predicate) -> Self {
        self.predicates.push(predicate);
        self
    }
    pub fn join(mut self, join: Join) -> Self {
        self.join = Some(join);
        self
    }
    /// Rows that tie under the column's collation are then ordered as `Identical` compares them.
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
        let (read, joined) = (quote("t"), quote("s"));
        let column = |name: &str| match self.join {
            Some(_) => format!("{read}.{}", quote(name)),
            None => quote(name),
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
                        .map(|c| column(c))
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
        let joined_column = |name: &str| format!("{joined}.{}", quote(name));
        let mut predicates: Vec<_> = self.predicates.iter().map(|p| (false, p)).collect();
        if let Some(join) = &self.join {
            sql.push_str(&format!(
                " AS {read} JOIN {}.{} AS {joined} ON ",
                quote(&join.schema),
                quote(&join.table)
            ));
            let on = join.columns.iter().map(|(r, j)| {
                let (r, j) = (column(r), joined_column(j));
                if join.joined_left {
                    format!("{j} = {r}")
                } else {
                    format!("{r} = {j}")
                }
            });
            sql.push_str(&on.collect::<Vec<_>>().join(" AND "));
            predicates.extend(join.key.iter().map(|p| (true, p)));
        }
        for (i, (on_joined, p)) in predicates.into_iter().enumerate() {
            let name = |c: &str| match on_joined {
                true => joined_column(c),
                false => column(c),
            };
            sql.push_str(if i == 0 { " WHERE " } else { " AND " });
            match p {
                Predicate::Equal(column, Value::Null)
                | Predicate::Identical(column, Value::Null)
                | Predicate::Same(column, Value::Null) => {
                    sql.push_str(&format!("{} IS NULL", name(column)))
                }
                Predicate::Equal(column, value) => {
                    sql.push_str(&format!("{} = {}", name(column), bind(value.clone())))
                }
                Predicate::Identical(column, value) => {
                    let column = name(column);
                    let equal = bind(value.clone());
                    let identical = bind(value.clone());
                    sql.push_str(&format!(
                        "{column} = {equal} AND (SELECT {column}) = {identical}"
                    ))
                }
                Predicate::Same(column, value) => {
                    let column = name(column);
                    let equal = bind(value.clone());
                    let identical = bind(value.clone());
                    let rendered = bind(value.clone());
                    sql.push_str(&format!(
                        "{column} = {equal} AND (SELECT {column}) = {identical} \
                         AND lower({column}) = lower({rendered})"
                    ))
                }
                Predicate::Prefix(column, text) | Predicate::DatetimePrefix(column, text) => {
                    if engine == Engine::Sqlite && matches!(p, Predicate::DatetimePrefix(..)) {
                        sql.push_str(&format!("typeof({}) = 'text' AND ", name(column)));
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
                        name(column),
                        bind(Value::Text(pattern))
                    ));
                }
            }
        }
        if !order.is_empty() {
            sql.push_str(" ORDER BY ");
            let direction = |d: &Direction| match d {
                Direction::Asc => "ASC",
                Direction::Desc => "DESC",
            };
            let plain = order
                .iter()
                .map(|(c, d)| format!("{} {}", column(c), direction(d)));
            let identical = order
                .iter()
                .map(|(c, d)| format!("(SELECT {}) {}", column(c), direction(d)));
            sql.push_str(&plain.chain(identical).collect::<Vec<_>>().join(", "));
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
