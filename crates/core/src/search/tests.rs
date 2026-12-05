use super::*;

#[test]
fn classification_and_bind_types() {
    use QueryKind::*;
    for (input, kind) in [
        ("a@b.co", Email),
        ("@b.co", Text),
        ("a@b..co", Text),
        ("a@@b.co", Text),
        ("6d58c097-4676-45c9-96fe-fdf537d3a57e", Uuid),
        ("6d58c097-4676-45c9-96fe-fdf537d3a57z", Text),
        ("2024-02-29", Date),
        ("1900-02-29", Text),
        ("2000-02-29", Date),
        ("2024-13-01", Text),
        ("text", Text),
        ("NaN", Text),
        ("1e9999", Text),
    ] {
        assert_eq!(
            classify(input),
            (kind, Value::Text(input.into())),
            "{input}"
        );
    }
    assert_eq!(classify("-0042"), (Integer, Value::Integer(-42)));
    assert_eq!(classify("1.5e2"), (Number, Value::Float(150.0)));
}

#[test]
fn compatible_columns_and_prefix_eligibility() {
    use Matches::*;
    use QueryKind as Q;
    use Semantic as S;
    for (kind, semantic, sql_type, expected) in [
        (Q::Email, S::Email, "varchar(255)", Exact),
        (Q::Email, S::Text, "TEXT", None),
        (Q::Email, S::Email, "INTEGER", None),
        (Q::Uuid, S::Id, "CHAR(36)", Exact),
        (Q::Uuid, S::Uuid, "UUID", Exact),
        (Q::Uuid, S::Id, "INTEGER", None),
        (Q::Integer, S::Id, "BIGINT", Exact),
        (Q::Integer, S::Money, "DECIMAL(7,2)", Exact),
        (Q::Integer, S::Id, "CHAR(36)", None),
        (Q::Number, S::Latitude, "DOUBLE PRECISION", Exact),
        (Q::Number, S::Id, "BIGINT", None),
        (Q::Date, S::Datetime, "TIMESTAMP", Exact),
        (Q::Date, S::Date, "TEXT", Exact),
        (Q::Date, S::Text, "TEXT", None),
        (Q::Text, S::Url, "TEXT", Exact),
        (Q::Text, S::Phone, "VARCHAR", Exact),
        (Q::Text, S::Binary, "BLOB", None),
        (Q::Text, S::Name, "TEXT", PrefixAndExact),
        (Q::Text, S::Email, "TEXT", PrefixAndExact),
        (Q::Text, S::Status, "TEXT", PrefixAndExact),
        (Q::Text, S::Text, "TEXT", PrefixAndExact),
        (Q::Text, S::Other, "TEXT", PrefixAndExact),
        (Q::Text, S::Other, "BLOB", None),
    ] {
        let col = Column {
            name: "c".into(),
            sql_type: sql_type.into(),
            semantic,
            nullable: true,
            is_pk: false,
        };
        assert!(
            compatible(kind, &col) == expected,
            "{kind:?} {semantic:?} {sql_type}"
        );
    }
}
