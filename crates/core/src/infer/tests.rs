use super::*;
use serde_json::{json, to_value};

fn table(name: &str, columns: &[(&str, &str)], pk: &[&str]) -> RawTable {
    RawTable {
        schema: "main".into(),
        name: name.into(),
        columns: columns
            .iter()
            .map(|(name, ty)| RawColumn {
                mixed_integer_text_storage: ty.is_empty(),
                name: (*name).into(),
                sql_type: (*ty).into(),
                nullable: !pk.contains(name),
            })
            .collect(),
        primary_key: names(pk),
        unique_constraints: vec![],
        foreign_keys: vec![],
        row_estimate: None,
        utf16_text: false,
    }
}

fn names(cols: &[&str]) -> Vec<String> {
    cols.iter().map(|s| (*s).into()).collect()
}

fn fk(cols: &[&str], schema: &str, table: &str, to: &[&str]) -> RawForeignKey {
    RawForeignKey {
        columns: names(cols),
        target_schema: schema.into(),
        target_table: table.into(),
        target_columns: names(to),
    }
}

#[test]
fn infers_key_spellings_and_plurals() {
    for (column, target) in [
        ("user_id", "users"),
        ("userId", "users"),
        ("UserID", "users"),
        ("category_id", "categories"),
        ("person_id", "people"),
        ("address_id", "addresses"),
        ("orderItemId", "order_items"),
        ("key_id", "keys"),
        ("user_id", "user"),
    ] {
        let t = table(target, &[("ID", "BIGINT")], &["ID"]);
        let orders = table("orders", &[(column, "INTEGER")], &[]);
        let schema = infer_schema("c1", &[orders, t]);
        assert_eq!(schema.relations.len(), 1, "{column}");
        let r = &schema.relations[0];
        assert!(r.confidence > 0.0 && r.confidence < 1.0);
        assert_eq!(r.kind, RelationKind::Inferred);
        assert_eq!(r.id, format!("c1:inferred:orders.{column}->{target}.ID"));
    }
}

#[test]
fn rejects_incompatible_ambiguous_nonunique_and_self_pk_matches() {
    let mut targets = vec![
        table("statuses", &[("id", "TEXT")], &["id"]),
        table("users", &[("id", "INT")], &[]),
        table("people", &[("id", "INT")], &["id"]),
        table("person", &[("id", "INT")], &["id"]),
        table(
            "logs",
            &[
                ("status_id", "INT"),
                ("user_id", "INT"),
                ("person_id", "INT"),
                ("id", "INT"),
                ("unknown_id", "INT"),
            ],
            &["id"],
        ),
    ];
    targets.push(table(
        "unknowns",
        &[("id", "INT"), ("part", "INT")],
        &["id", "part"],
    ));
    let mut same = table(
        "events",
        &[("id", "INT"), ("event_id", "INT")],
        &["event_id"],
    );
    same.unique_constraints.push(names(&["id"]));
    targets.push(same);
    assert!(infer_schema("c1", &targets).relations.is_empty());
    targets[1].unique_constraints.push(names(&["id"]));
    let inferred = infer_schema("c1", &targets);
    assert_eq!(inferred.relations.len(), 1);
    assert_eq!(inferred.relations[0].to.entity, "c1:main.users");
    targets[1].schema = "elsewhere".into();
    assert!(infer_schema("c1", &targets).relations.is_empty());
}

#[test]
fn real_fk_takes_precedence_and_matches_wire_shape() {
    let mut orders = table("orders", &[("user_id", "INT")], &[]);
    orders
        .foreign_keys
        .push(fk(&["user_id"], "main", "users", &["id"]));
    let schema = infer_schema(
        "c1",
        &[orders, table("users", &[("id", "INTEGER")], &["id"])],
    );
    assert_eq!(
        to_value(schema.relations).unwrap(),
        json!([{
            "id":"c1:fk:orders.user_id->users.id", "kind":"fk", "navigable":true, "confidence":1.0,
            "from":{"entity":"c1:main.orders","columns":["user_id"]},"to":{"entity":"c1:main.users","columns":["id"]},"name":"orders.user_id → users"
        }])
    );
}

#[test]
fn composite_fk_suppresses_inference_only_for_its_member_columns() {
    let mut users = table("users", &[("id", "INT"), ("tenant_id", "INT")], &["id"]);
    users.unique_constraints.push(names(&["id", "tenant_id"]));
    let mut orders = table(
        "orders",
        &[
            ("user_id", "INT"),
            ("tenant_id", "INT"),
            ("product_id", "INT"),
        ],
        &[],
    );
    orders.foreign_keys.push(fk(
        &["user_id", "tenant_id"],
        "main",
        "users",
        &["id", "tenant_id"],
    ));
    let schema = infer_schema(
        "c1",
        &[
            orders,
            users,
            table("tenants", &[("id", "INT")], &["id"]),
            table("products", &[("id", "INT")], &["id"]),
        ],
    );
    let ids: Vec<_> = schema.relations.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(
        ids,
        [
            "c1:fk:orders.user_id,tenant_id->users.id,tenant_id",
            "c1:inferred:orders.product_id->products.id",
            "c1:inferred:users.tenant_id->tenants.id",
        ]
    );
}

#[test]
fn composite_and_punctuated_names_remain_distinct_and_stable() {
    let mut orders = table(
        "order.items",
        &[("a,b", "INT"), ("a", "INT"), ("b", "INT")],
        &["a", "b"],
    );
    orders.foreign_keys = vec![
        fk(&["a,b"], "org", "user%", &["a,b"]),
        fk(&["a", "b"], "org", "user%", &["a", "b"]),
    ];
    let mut other = orders.clone();
    other.schema = "a.b".into();
    let input = [orders, other];
    let schema = infer_schema("c1", &input);
    assert_eq!(schema.entities[0].id, "c1:a%2Eb.order%2Eitems");
    assert_eq!(schema.relations.len(), 4);
    assert!(
        schema
            .relations
            .iter()
            .any(|r| r.id == "c1:fk:order%2Eitems.a%2Cb->org.user%25.a%2Cb")
    );
    assert!(
        schema
            .relations
            .iter()
            .any(|r| r.id == "c1:fk:a%2Eb.order%2Eitems.a,b->org.user%25.a,b")
    );
    let [mut x, y] = input;
    x.foreign_keys.reverse();
    assert_eq!(
        to_value(schema).unwrap(),
        to_value(infer_schema("c1", &[y, x])).unwrap()
    );
}

#[test]
fn semantics_match_wire_values_and_respect_declared_types() {
    for (name, ty, expected) in [
        ("userId", "INTEGER", "id"),
        ("contact_email", "varchar(255)", "email"),
        ("website", "TEXT", "url"),
        ("id", "UUID", "uuid"),
        ("createdAt", "TEXT", "datetime"),
        ("birth_date", "TEXT", "date"),
        ("unit_price", "decimal(9,2)", "money"),
        ("latitude", "REAL", "latitude"),
        ("lon", "float", "longitude"),
        ("phone", "TEXT", "phone"),
        ("isVerified", "INT", "boolean"),
        ("state", "TEXT", "status"),
        ("fullName", "TEXT", "name"),
        ("body", "TEXT", "text"),
        ("quantity", "int", "number"),
        ("payload", "jsonb", "json"),
        ("photo", "blob", "binary"),
        ("opaque", "custom", "other"),
        ("email", "integer", "number"),
        ("created", "timestamp with time zone", "datetime"),
        ("due", "DATE", "date"),
        ("enabled", "bool", "boolean"),
    ] {
        assert_eq!(
            to_value(semantic(&words(name), family(ty))).unwrap(),
            json!(expected),
            "{name} {ty}"
        );
    }
}

#[test]
fn labels_prioritize_readable_columns_and_preserve_catalog_names() {
    for (cols, expected) in [
        (
            vec![("code", "TEXT"), ("email", "TEXT"), ("fullName", "TEXT")],
            Some("fullName"),
        ),
        (vec![("title", "TEXT"), ("name", "BLOB")], Some("title")),
        (vec![("email", "TEXT")], Some("email")),
        (vec![("username", "TEXT")], Some("username")),
        (vec![("code", "TEXT")], Some("code")),
        (vec![("body", "TEXT")], None),
    ] {
        let e = entity("c1", &table("order_items", &cols, &[]));
        assert_eq!(e.label_column.as_deref(), expected);
        assert_eq!(e.display_name, "Order items");
    }
}

#[test]
fn schema_serializes_all_fields_including_unknown_estimate_and_label() {
    let schema = infer_schema(
        "c1",
        &[table(
            "order_items",
            &[("id", "INT"), ("body", "TEXT")],
            &["id"],
        )],
    );
    assert_eq!(
        to_value(schema).unwrap(),
        json!({"entities":[{"id":"c1:main.order_items","connection_id":"c1","schema":"main","table":"order_items","display_name":"Order items","columns":[{"name":"id","sql_type":"INT","nullable":false,"is_pk":true,"semantic":"id"},{"name":"body","sql_type":"TEXT","nullable":true,"is_pk":false,"semantic":"text"}],"primary_key":["id"],"row_estimate":null,"label_column":null}],"relations":[]})
    );
}
