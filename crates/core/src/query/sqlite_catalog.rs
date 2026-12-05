#[derive(Clone, Copy)]
pub(crate) enum CatalogPage {
    Columns,
    Indexes,
    IndexColumns,
    ForeignKeys,
}
impl CatalogPage {
    pub(crate) fn sql(self) -> &'static str {
        match self {
            Self::Columns => {
                "SELECT name, type, `notnull`, pk, hidden FROM temp.pragma_table_xinfo(?, 'main') ORDER BY cid LIMIT ? OFFSET ?"
            }
            Self::Indexes => {
                "SELECT name, `unique`, origin, partial FROM temp.pragma_index_list(?, 'main') ORDER BY seq LIMIT ? OFFSET ?"
            }
            Self::IndexColumns => {
                "SELECT name FROM temp.pragma_index_info(?, 'main') ORDER BY seqno LIMIT ? OFFSET ?"
            }
            Self::ForeignKeys => {
                "SELECT id, `table`, `from`, `to` FROM temp.pragma_foreign_key_list(?, 'main') ORDER BY id, seq LIMIT ? OFFSET ?"
            }
        }
    }
}

/// The exception covers the complete generated statements, including argument positions.
pub(crate) fn is_catalog_select(sql: &str) -> bool {
    use CatalogPage::*;
    [Columns, Indexes, IndexColumns, ForeignKeys]
        .iter()
        .any(|page| page.sql() == sql)
}

#[cfg(test)]
mod tests {
    use super::CatalogPage::*;
    use crate::{readonly::assert_select, source::Engine};

    #[test]
    fn generated_catalog_pages_are_guarded_sqlite_selects() {
        for page in [Columns, Indexes, IndexColumns, ForeignKeys] {
            assert_select(page.sql(), Engine::Sqlite).unwrap();
            for engine in [Engine::Mysql, Engine::Postgres, Engine::Mssql] {
                assert!(assert_select(page.sql(), engine).is_err());
            }
        }
    }
    #[test]
    fn unlisted_functions_and_pragma_statements_are_rejected() {
        for name in [
            "pragma_unused_metadata",
            "pragma_wal_checkpoint",
            "pragma_optimize",
            "pragma_incremental_vacuum",
            "pragma_journal_mode",
        ] {
            let sql = Columns.sql().replace("pragma_table_xinfo", name);
            assert!(assert_select(&sql, Engine::Sqlite).is_err(), "{name}");
        }
        for sql in [
            "PRAGMA journal_mode",
            "PRAGMA query_only = ON",
            "PRAGMA query_only(ON)",
        ] {
            assert!(assert_select(sql, Engine::Sqlite).is_err(), "{sql}");
        }
    }
    #[test]
    fn catalog_pages_require_exact_arguments_names_and_query_context() {
        let sql = IndexColumns.sql();
        for query in [
            sql.replace("pragma_index_info", "PRAGMA_INDEX_INFO"),
            sql.replace("pragma_index_info", "\"PRAGMA_INDEX_INFO\""),
            sql.replace("temp.", "main."),
            sql.replace("temp.", ""),
            sql.replace("?, 'main'", "'users', 'main'"),
            sql.replace("?, 'main'", "?"),
            sql.replace("'main'", "'temp'"),
            sql.replace("LIMIT ? OFFSET ?", "LIMIT 1"),
            sql.replace("SELECT name", "SELECT *"),
            format!("SELECT * FROM ({sql})"),
            format!("WITH c AS ({sql}) SELECT * FROM c"),
            "SELECT temp.pragma_index_info(?, 'main')".into(),
            "SELECT name FROM t WHERE temp.pragma_index_info(?, 'main') = 1".into(),
            "SELECT * FROM (t JOIN temp.pragma_index_info(?, 'main') ON t.id = seqno)".into(),
        ] {
            assert!(assert_select(&query, Engine::Sqlite).is_err(), "{query}");
            assert!(!super::is_catalog_select(&query), "{query}");
        }
    }
}
