#!/usr/bin/env python3
"""Generate Rowtrail's deterministic e-commerce sample database.

Python 3 standard library only. The same seed and scale always produce the same
data: every random value comes from per-table ``random.Random`` instances seeded
with a string (string seeds are hashed with SHA-512, so they do not depend on
PYTHONHASHSEED), there is no wall-clock time (``BASE_DATE`` is the dataset's
"now") and UUIDs are derived from the PRNG.

Usage (from the repository root)::

    python3 dev/make_sample.py                 # writes dev/sample.db
    python3 dev/make_sample.py --verify        # ... and checks the invariants
    python3 dev/make_sample.py --emit-sql      # ... and writes dev/sql/<engine>.sql
                                               #     plus dev/sample_schema.sql
    python3 dev/make_sample.py --digest        # prints a SHA-256 of the data

See dev/README.md for the schema, the relation ground truth and known values.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import itertools
import json
import random
import sqlite3
import sys
import tempfile
import time
import unicodedata
import uuid
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path

DEV_DIR = Path(__file__).resolve().parent
DEFAULT_SEED = 20260101
BASE_DATE = dt.datetime(2026, 1, 1, 0, 0, 0)  # the dataset's "now"
KNOWN_EMAIL = "juan.perez@example.com"
POWER_USER_ID = 2
POWER_USER_EMAIL = "maria.garcia@example.com"
POWER_USER_ORDERS = 300
ORDER_ID_START = 100001

# Default sizes (scaled by --scale). Other tables derive from these.
SIZES = {
    "accounts": 1500,
    "users": 5000,
    "suppliers": 120,
    "products": 2000,
    "orders": 40000,
    "reviews": 12000,
    "support_tickets": 3000,
}

ENGINES = ("sqlite", "postgres", "mysql", "mssql")

# --------------------------------------------------------------------------
# Schema
# --------------------------------------------------------------------------
# Column type tokens: int, bigint, smallint, varchar:N, char:N, text, money,
# date, timestamp, bool, double, uuid, json.


class Table:
    def __init__(self, name, columns, pk=(), fks=(), uniques=(), indexes=(), inferred=(), comment=""):
        self.name = name
        self.columns = [(c[0], c[1], c[2] if len(c) > 2 else False) for c in columns]
        self.pk = list(pk)
        # (column, ref_table, ref_column) -- real FOREIGN KEY constraints
        self.fks = list(fks)
        self.uniques = list(uniques)  # column names (single-column UNIQUE)
        self.indexes = list(indexes)  # column names (single-column, non-unique)
        # (column, ref_table, ref_column) -- naming-convention only, no constraint
        self.inferred = list(inferred)
        self.comment = comment

    def col_names(self):
        return [c[0] for c in self.columns]

    def col_types(self):
        return [c[1] for c in self.columns]


N = True  # nullable marker for readability

SCHEMA = [
    Table("accounts", [
        ("id", "int"), ("public_id", "uuid"), ("name", "varchar:160"), ("email", "varchar:255"),
        ("is_business", "bool"), ("plan", "varchar:20"), ("status", "varchar:20"),
        ("country_code", "char:2"), ("tax_id", "varchar:32", N), ("created_at", "timestamp"),
    ], pk=["id"], uniques=["public_id"], indexes=["email"],
        comment="Customer accounts (households or companies); billing email."),
    Table("users", [
        ("id", "int"), ("account_id", "int"), ("public_id", "uuid"), ("email", "varchar:255"),
        ("first_name", "varchar:80"), ("last_name", "varchar:80"), ("phone", "varchar:32", N),
        ("birth_date", "date", N), ("is_admin", "bool"), ("marketing_opt_in", "bool"),
        ("created_at", "timestamp"), ("last_login_at", "timestamp", N),
    ], pk=["id"], fks=[("account_id", "accounts", "id")], uniques=["public_id", "email"],
        indexes=["account_id"], comment="People who log in; each belongs to one account."),
    Table("addresses", [
        ("id", "int"), ("user_id", "int"), ("label", "varchar:40"), ("recipient_name", "varchar:160"),
        ("line1", "varchar:200"), ("line2", "varchar:200", N), ("city", "varchar:80"),
        ("postal_code", "varchar:16"), ("country_code", "char:2"), ("latitude", "double"),
        ("longitude", "double"), ("is_default", "bool"), ("created_at", "timestamp"),
    ], pk=["id"], indexes=["user_id"], inferred=[("user_id", "users", "id")],
        comment="Postal addresses with coordinates."),
    Table("categories", [
        ("id", "int"), ("parent_id", "int", N), ("name", "varchar:80"), ("slug", "varchar:160"),
        ("sort_order", "int"),
    ], pk=["id"], fks=[("parent_id", "categories", "id")], uniques=["slug"], indexes=["parent_id"],
        comment="Product category tree (self-referencing)."),
    Table("suppliers", [
        ("id", "int"), ("name", "varchar:160"), ("website", "varchar:255"),
        ("contact_email", "varchar:255"), ("phone", "varchar:32", N), ("country_code", "char:2"),
        ("is_preferred", "bool"), ("created_at", "timestamp"),
    ], pk=["id"], comment="Product suppliers."),
    Table("products", [
        ("id", "int"), ("sku", "varchar:32"), ("name", "varchar:200"), ("category_id", "int"),
        ("supplierId", "int"), ("price", "money"), ("currency", "char:3"), ("image_url", "varchar:500"),
        ("weight_kg", "double"), ("is_active", "bool"), ("attributes", "json"), ("created_at", "timestamp"),
    ], pk=["id"], fks=[("category_id", "categories", "id")], uniques=["sku"],
        indexes=["category_id", "supplierId"], inferred=[("supplierId", "suppliers", "id")],
        comment="Catalog. `supplierId` is deliberately camelCase."),
    Table("product_categories", [
        ("product_id", "int"), ("category_id", "int"),
    ], pk=["product_id", "category_id"],
        fks=[("product_id", "products", "id"), ("category_id", "categories", "id")],
        indexes=["category_id"], comment="Many-to-many link table (composite primary key)."),
    Table("warehouse", [
        ("id", "int"), ("code", "varchar:10"), ("name", "varchar:120"), ("city", "varchar:80"),
        ("country_code", "char:2"), ("latitude", "double"), ("longitude", "double"),
        ("is_active", "bool"), ("opened_on", "date"),
    ], pk=["id"], uniques=["code"], comment="Deliberately singular table name."),
    Table("stock", [
        ("product_id", "int"), ("warehouse_id", "int"), ("qty_on_hand", "int"), ("qty_reserved", "int"),
        ("reorder_level", "int"), ("updated_at", "timestamp"),
    ], pk=["product_id", "warehouse_id"], fks=[("product_id", "products", "id")],
        indexes=["warehouse_id"], inferred=[("warehouse_id", "warehouse", "id")],
        comment="Stock per product and warehouse (composite primary key)."),
    Table("orders", [
        ("id", "bigint"), ("public_id", "uuid"), ("order_number", "varchar:20"), ("user_id", "int"),
        ("shipping_address_id", "int"), ("status", "varchar:20"), ("channel", "varchar:16"),
        ("currency", "char:3"), ("subtotal_amount", "money"), ("shipping_amount", "money"),
        ("tax_amount", "money"), ("total_amount", "money"), ("is_gift", "bool"), ("notes", "text", N),
        ("placed_at", "timestamp"), ("updated_at", "timestamp"),
    ], pk=["id"], fks=[("user_id", "users", "id"), ("shipping_address_id", "addresses", "id")],
        uniques=["public_id", "order_number"], indexes=["user_id", "shipping_address_id", "placed_at"],
        comment="Orders; ids start at 100001."),
    Table("order_items", [
        ("order_id", "bigint"), ("line_no", "smallint"), ("product_id", "int"), ("quantity", "int"),
        ("unit_price", "money"), ("discount_amount", "money"), ("line_total", "money"),
    ], pk=["order_id", "line_no"], fks=[("order_id", "orders", "id")], indexes=["product_id"],
        inferred=[("product_id", "products", "id")], comment="Order lines (composite primary key)."),
    Table("order_status_history", [
        ("order_id", "int"), ("status", "varchar:20"), ("changed_at", "timestamp"),
        ("changed_by", "varchar:40"), ("note", "text", N),
    ], pk=[], indexes=["order_id"], inferred=[("order_id", "orders", "id")],
        comment="Status transitions. No primary key; order_id is INTEGER while orders.id is BIGINT."),
    Table("payments", [
        ("id", "int"), ("order_id", "bigint"), ("external_ref", "uuid"), ("processor_id", "varchar:40"),
        ("method", "varchar:20"), ("status", "varchar:20"), ("amount", "money"), ("currency", "char:3"),
        ("card_last4", "char:4", N), ("created_at", "timestamp"), ("captured_at", "timestamp", N),
    ], pk=["id"], fks=[("order_id", "orders", "id")], uniques=["external_ref"], indexes=["order_id"],
        comment="Payment attempts. `processor_id` is NOT a relation (there is no processors table)."),
    Table("shipments", [
        ("id", "int"), ("order_id", "bigint"), ("carrier", "varchar:30"), ("tracking_number", "varchar:40"),
        ("tracking_url", "varchar:500"), ("status", "varchar:20"), ("weight_kg", "double"),
        ("shipped_at", "timestamp"), ("estimated_delivery", "date"), ("delivered_at", "timestamp", N),
    ], pk=["id"], indexes=["order_id"], inferred=[("order_id", "orders", "id")],
        comment="Shipments of shipped/delivered orders."),
    Table("reviews", [
        ("id", "int"), ("ProductID", "int"), ("user_id", "int"), ("rating", "smallint"),
        ("title", "varchar:120"), ("body", "text"), ("is_verified_purchase", "bool"),
        ("helpful_votes", "int"), ("created_at", "timestamp"),
    ], pk=["id"], fks=[("user_id", "users", "id")], indexes=["ProductID", "user_id"],
        inferred=[("ProductID", "products", "id")], comment="Product reviews. `ProductID` is deliberately PascalCase."),
    Table("support_tickets", [
        ("id", "int"), ("external_ref", "uuid"), ("account_id", "int", N), ("user_id", "int", N),
        ("order_id", "bigint", N), ("contact_email", "varchar:255"), ("subject", "varchar:200"),
        ("status", "varchar:20"), ("priority", "varchar:10"), ("channel", "varchar:10"),
        ("opened_at", "timestamp"), ("closed_at", "timestamp", N), ("satisfaction_score", "smallint", N),
    ], pk=["id"], fks=[("user_id", "users", "id")], uniques=["external_ref"],
        indexes=["account_id", "user_id", "order_id", "contact_email"],
        inferred=[("account_id", "accounts", "id"), ("order_id", "orders", "id")],
        comment="Customer support tickets."),
]


def sql_type(token: str, engine: str) -> str:
    kind, _, arg = token.partition(":")
    if kind == "varchar":
        return f"NVARCHAR({arg})" if engine == "mssql" else f"VARCHAR({arg})"
    if kind == "char":
        return f"CHAR({arg})"
    table = {
        #            sqlite      generic             postgres            mysql          mssql
        "int":      ("INTEGER", "INTEGER", "INTEGER", "INT", "INT"),
        "bigint":   ("BIGINT", "BIGINT", "BIGINT", "BIGINT", "BIGINT"),
        "smallint": ("SMALLINT", "SMALLINT", "SMALLINT", "SMALLINT", "SMALLINT"),
        "text":     ("TEXT", "TEXT", "TEXT", "TEXT", "NVARCHAR(MAX)"),
        "money":    ("DECIMAL(12,2)",) * 5,
        "date":     ("DATE",) * 5,
        "timestamp": ("TIMESTAMP", "TIMESTAMP", "TIMESTAMP", "DATETIME", "DATETIME2(0)"),
        "bool":     ("BOOLEAN", "BOOLEAN", "BOOLEAN", "BOOLEAN", "BIT"),
        "double":   ("REAL", "DOUBLE PRECISION", "DOUBLE PRECISION", "DOUBLE", "FLOAT"),
        "uuid":     ("CHAR(36)", "CHAR(36)", "UUID", "CHAR(36)", "UNIQUEIDENTIFIER"),
        "json":     ("TEXT", "TEXT", "JSONB", "JSON", "NVARCHAR(MAX)"),
    }
    idx = {"sqlite": 0, "generic": 1, "postgres": 2, "mysql": 3, "mssql": 4}[engine]
    return table[kind][idx]


def q(name: str, engine: str) -> str:
    if engine == "mysql":
        return f"`{name}`"
    if engine == "mssql":
        return f"[{name}]"
    return f'"{name}"'


def tname(table: str, engine: str) -> str:
    return f"[dbo].[{table}]" if engine == "mssql" else q(table, engine)


def create_table_sql(t: Table, engine: str, inline_fks: bool) -> str:
    lines = []
    for name, token, nullable in t.columns:
        lines.append(f"    {q(name, engine)} {sql_type(token, engine)}{'' if nullable else ' NOT NULL'}")
    if t.pk:
        cols = ", ".join(q(c, engine) for c in t.pk)
        lines.append(f"    CONSTRAINT {q('pk_' + t.name, engine)} PRIMARY KEY ({cols})")
    for col in t.uniques:
        lines.append(f"    CONSTRAINT {q(f'uq_{t.name}_{col.lower()}', engine)} UNIQUE ({q(col, engine)})")
    if inline_fks:
        for col, ref, refcol in t.fks:
            lines.append(
                f"    CONSTRAINT {q(f'fk_{t.name}_{col.lower()}', engine)} FOREIGN KEY ({q(col, engine)})"
                f" REFERENCES {q(ref, engine)} ({q(refcol, engine)})"
            )
    suffix = " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4" if engine == "mysql" else ""
    return f"CREATE TABLE {tname(t.name, engine)} (\n" + ",\n".join(lines) + f"\n){suffix};"


def add_fk_sql(t: Table, engine: str):
    for col, ref, refcol in t.fks:
        yield (
            f"ALTER TABLE {tname(t.name, engine)} ADD CONSTRAINT {q(f'fk_{t.name}_{col.lower()}', engine)}"
            f" FOREIGN KEY ({q(col, engine)}) REFERENCES {tname(ref, engine)} ({q(refcol, engine)});"
        )


def index_sql(t: Table, engine: str):
    for col in t.indexes:
        yield f"CREATE INDEX {q(f'ix_{t.name}_{col.lower()}', engine)} ON {tname(t.name, engine)} ({q(col, engine)});"


def inferred_comments(t: Table) -> list[str]:
    return [f"-- inferred-only relation (no constraint): {t.name}.{c} -> {r}.{rc}" for c, r, rc in t.inferred]


# --------------------------------------------------------------------------
# Value helpers
# --------------------------------------------------------------------------

CENT = Decimal("0.01")


def money(x) -> Decimal:
    return Decimal(str(x)).quantize(CENT, rounding=ROUND_HALF_UP)


def ts(d: dt.datetime) -> str:
    return d.strftime("%Y-%m-%d %H:%M:%S")


def day(d: dt.date) -> str:
    return d.strftime("%Y-%m-%d")


def parse_ts(s: str) -> dt.datetime:
    return dt.datetime.strptime(s, "%Y-%m-%d %H:%M:%S")


def rand_uuid(rng: random.Random) -> str:
    return str(uuid.UUID(int=rng.getrandbits(128), version=4))


def rand_between(rng: random.Random, start: dt.datetime, end: dt.datetime) -> dt.datetime:
    span = int((end - start).total_seconds())
    return start + dt.timedelta(seconds=rng.randrange(max(span, 1)))


def coord(x: float) -> float:
    return float(f"{x:.6f}")


_FOLD = str.maketrans({"ø": "o", "Ø": "O", "æ": "ae", "ß": "ss", "'": "", " ": "", "&": "and"})


def ascii_slug(s: str, sep: str = "") -> str:
    s = s.translate(_FOLD)
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode("ascii").lower()
    out = []
    for ch in s:
        out.append(ch if ch.isalnum() else sep)
    slug = "".join(out)
    while sep and sep * 2 in slug:
        slug = slug.replace(sep * 2, sep)
    return slug.strip(sep) if sep else slug


def digits(rng: random.Random, n: int) -> str:
    return "".join(str(rng.randrange(10)) for _ in range(n))


# --------------------------------------------------------------------------
# Reference data
# --------------------------------------------------------------------------

FIRST_NAMES = [
    "Juan", "María", "José", "Lucía", "Carlos", "Ana", "Luis", "Elena", "Javier", "Sofía", "Miguel",
    "Laura", "David", "Carmen", "Pablo", "Marta", "Daniel", "Paula", "Alejandro", "Sara", "James", "Emma",
    "Oliver", "Olivia", "William", "Amelia", "Noah", "Isla", "Liam", "Ava", "Lucas", "Chloé", "Hugo",
    "Léa", "Louis", "Manon", "Leon", "Mia", "Finn", "Hannah", "Matteo", "Giulia", "Lorenzo", "Chiara",
    "João", "Beatriz", "Tiago", "Inês", "Zoë", "Søren",
]
LAST_NAMES = [
    "García", "Martínez", "López", "Sánchez", "Pérez", "Gómez", "Fernández", "Ruiz", "Díaz", "Moreno",
    "Muñoz", "Álvarez", "Romero", "Navarro", "Torres", "Smith", "Jones", "Taylor", "Brown", "Wilson",
    "Evans", "Johnson", "Miller", "Davis", "Martin", "Bernard", "Dubois", "Moreau", "Laurent", "Müller",
    "Schmidt", "Schneider", "Fischer", "Weber", "Rossi", "Russo", "Ferrari", "Esposito", "Bianchi",
    "Silva", "Santos", "Ferreira", "Pereira", "O'Brien", "Nguyen",
]
EMAIL_DOMAINS = ["example.com", "example.org", "example.net", "mail.example.com", "post.example.org"]

# country -> (weight, currency, tax rate, cities[(name, lat, lon)])
COUNTRIES = {
    "ES": (30, "EUR", "0.21", [("Madrid", 40.4168, -3.7038), ("Barcelona", 41.3874, 2.1686),
                               ("Valencia", 39.4699, -0.3763), ("Sevilla", 37.3891, -5.9845),
                               ("Bilbao", 43.2630, -2.9350)]),
    "FR": (14, "EUR", "0.20", [("Paris", 48.8566, 2.3522), ("Lyon", 45.7640, 4.8357), ("Marseille", 43.2965, 5.3698)]),
    "DE": (14, "EUR", "0.19", [("Berlin", 52.5200, 13.4050), ("München", 48.1351, 11.5820), ("Hamburg", 53.5511, 9.9937)]),
    "IT": (10, "EUR", "0.22", [("Roma", 41.9028, 12.4964), ("Milano", 45.4642, 9.1900), ("Torino", 45.0703, 7.6869)]),
    "PT": (7, "EUR", "0.23", [("Lisboa", 38.7223, -9.1393), ("Porto", 41.1579, -8.6291)]),
    "GB": (13, "GBP", "0.20", [("London", 51.5074, -0.1278), ("Manchester", 53.4808, -2.2426), ("Edinburgh", 55.9533, -3.1883)]),
    "US": (12, "USD", "0.0725", [("New York", 40.7128, -74.0060), ("San Francisco", 37.7749, -122.4194),
                                  ("Chicago", 41.8781, -87.6298), ("Austin", 30.2672, -97.7431)]),
}
COUNTRY_CODES = list(COUNTRIES)
FX = {"EUR": Decimal("1"), "GBP": Decimal("0.86"), "USD": Decimal("1.08")}


def pick_country(rng: random.Random) -> str:
    return rng.choices(COUNTRY_CODES, weights=[COUNTRIES[c][0] for c in COUNTRY_CODES])[0]


def sample_phone(rng: random.Random) -> str:
    return f"TEST-{digits(rng, 8)}"


# Category tree: (name, children) where children is either a list of nouns (leaf) or a list of subtrees.
CATEGORY_TREE = [
    ("Electronics", [
        ("Computers", [("Laptops", ["Laptop", "Ultrabook"]), ("Monitors", ["Monitor", "4K Display"]),
                       ("Keyboards & Mice", ["Keyboard", "Mouse"])]),
        ("Phones", [("Smartphones", ["Smartphone"]), ("Accessories", ["Charger", "Phone Case", "USB-C Cable"])]),
        ("Audio", [("Headphones", ["Headphones", "Earbuds"]), ("Speakers", ["Speaker", "Soundbar"])]),
    ]),
    ("Home & Kitchen", [
        ("Kitchen", [("Cookware", ["Frying Pan", "Saucepan", "Dutch Oven"]),
                     ("Small Appliances", ["Kettle", "Toaster", "Blender"])]),
        ("Furniture", ["Desk", "Bookshelf", "Armchair"]),
        ("Decor", ["Lamp", "Vase", "Wall Clock"]),
    ]),
    ("Books", [
        ("Fiction", ["Novel", "Thriller", "Short Stories"]),
        ("Non-fiction", ["Biography", "Cookbook", "History Book"]),
        ("Children's Books", ["Picture Book", "Activity Book"]),
    ]),
    ("Fashion", [
        ("Men", [("Shoes", ["Sneakers", "Boots"]), ("Shirts", ["Shirt", "Polo"])]),
        ("Women", [("Shoes", ["Sneakers", "Sandals"]), ("Dresses", ["Dress", "Skirt"])]),
        ("Accessories", ["Backpack", "Wallet", "Sunglasses"]),
    ]),
    ("Sports & Outdoors", [
        ("Cycling", ["Bike Helmet", "Bike Light", "Road Bike"]),
        ("Camping", ["Tent", "Sleeping Bag", "Camping Stove"]),
        ("Fitness", ["Yoga Mat", "Dumbbell Set", "Resistance Band"]),
    ]),
    ("Toys & Games", [("Board Games", ["Board Game", "Card Game"]), ("Puzzles", ["Jigsaw Puzzle", "3D Puzzle"])]),
    ("Grocery", [("Coffee & Tea", ["Coffee Beans", "Green Tea"]), ("Snacks", ["Dark Chocolate", "Trail Mix"])]),
    ("Beauty", [("Skincare", ["Face Cream", "Sunscreen"]), ("Fragrance", ["Eau de Parfum", "Body Mist"])]),
    ("Deals", [("Gift Ideas", []), ("Black Friday", [])]),  # secondary categories only (no products of their own)
]
PRICE_RANGE = {  # top-level category -> (min, max) EUR
    "Electronics": (9, 1900), "Home & Kitchen": (8, 650), "Books": (5, 45), "Fashion": (9, 260),
    "Sports & Outdoors": (7, 1200), "Toys & Games": (6, 120), "Grocery": (2, 45), "Beauty": (4, 160),
}
BRANDS = ["Nordia", "Altavia", "Kestrel", "Lumo", "Brisa", "Okapi", "Vela", "Tundra", "Arbor", "Pixelon",
          "Cobalto", "Fjell"]
ADJECTIVES = ["Compact", "Classic", "Pro", "Ultra", "Eco", "Smart", "Deluxe", "Essential", "Travel", "Premium",
              "Mini", "Max"]
COLORS = ["black", "white", "grey", "navy", "red", "green", "beige", "silver"]
SUPPLIER_WORDS = ["Iberia", "Atlas", "Nova", "Delta", "Polar", "Sierra", "Costa", "Union", "Apex", "Orion",
                  "Meridian", "Boreal", "Solar", "Cumbre", "Rhein", "Tamesis", "Lusitania", "Alpine"]
SUPPLIER_KINDS = ["Trading", "Distribution", "Imports", "Manufacturing", "Wholesale", "Goods", "Supply"]
SUPPLIER_SUFFIX = {"ES": "S.L.", "FR": "SARL", "DE": "GmbH", "IT": "S.r.l.", "PT": "Lda.", "GB": "Ltd", "US": "Inc."}
COMPANY_WORDS = ["Acme", "Bluebird", "Cedro", "Dunas", "Estrella", "Faro", "Granada", "Helios", "Indigo",
                 "Jara", "Kraken", "Lince", "Mirlo", "Nimbus", "Olivo", "Pinar", "Quercus", "Roble"]
COMPANY_KINDS = ["Foods", "Studio", "Consulting", "Labs", "Logistics", "Design", "Hotels", "Clinic", "Media"]

WAREHOUSES = [
    ("MAD1", "Madrid Central", "Madrid", "ES", 40.3456, -3.6102, True, "2018-03-01"),
    ("BCN1", "Barcelona Port", "Barcelona", "ES", 41.3412, 2.1310, True, "2019-06-15"),
    ("LYS1", "Lyon Saint-Priest", "Lyon", "FR", 45.6967, 4.9406, True, "2020-02-10"),
    ("HAM1", "Hamburg Nord", "Hamburg", "DE", 53.6304, 10.0060, True, "2020-09-01"),
    ("MIL1", "Milano Linate", "Milano", "IT", 45.4490, 9.2780, True, "2021-04-20"),
    ("LIS1", "Lisboa Sul", "Lisboa", "PT", 38.7000, -9.1800, False, "2021-11-05"),
    ("MAN1", "Manchester Trafford", "Manchester", "GB", 53.4631, -2.3218, True, "2022-01-17"),
    ("NJY1", "New Jersey East", "Newark", "US", 40.7357, -74.1724, True, "2023-05-02"),
]
CARRIERS = {
    "ES": ["SEUR", "Correos Express", "DHL"], "FR": ["La Poste", "DHL"], "DE": ["DHL", "DPD"],
    "IT": ["BRT", "DHL"], "PT": ["CTT", "DHL"], "GB": ["Royal Mail", "DPD"], "US": ["UPS", "FedEx"],
}
TICKET_SUBJECTS = [
    "Where is my order?", "Item arrived damaged", "Wrong size received", "Refund not received yet",
    "Cannot log in to my account", "Change shipping address", "Invoice request", "Payment charged twice",
    "Missing item in package", "Question about warranty", "Cancel my order", "Discount code not working",
]
REVIEW_TITLES = {
    1: ["Very disappointed", "Broke after a week", "Not as described"],
    2: ["Meh", "Expected more", "Poor quality"],
    3: ["It's okay", "Average", "Does the job"],
    4: ["Good value", "Pretty good", "Happy with it"],
    5: ["Excellent!", "Love it", "Perfect, would buy again"],
}
REVIEW_BODIES = [
    "Arrived on time and well packed.", "The color is slightly different from the photo.",
    "Works exactly as expected.", "Customer support was very helpful.", "I'd recommend it to a friend.",
    "Size runs a bit small.", "Battery life could be better.", "Great quality for the price.",
    "Took longer than expected to arrive.", "My kids love it.",
]
ORDER_NOTES = ["Please leave at the door", "Ring twice", "Gift - no invoice in the box",
               "Deliver after 6pm", "Call before delivery", "Fragile, handle with care"]


# --------------------------------------------------------------------------
# Generation
# --------------------------------------------------------------------------


def generate(seed: int, scale: float) -> dict[str, list[tuple]]:
    def rng_for(name: str) -> random.Random:
        return random.Random(f"rowtrail-sample:{seed}:{name}")

    def scaled(key: str, minimum: int = 1) -> int:
        return max(minimum, int(round(SIZES[key] * scale)))

    n_users = scaled("users", 10)
    n_accounts = min(scaled("accounts", 3), n_users)
    n_suppliers = scaled("suppliers", 3)
    n_products = scaled("products", 10)
    n_orders = scaled("orders", 20)
    n_reviews = scaled("reviews", 5)
    n_tickets = scaled("support_tickets", 5)
    power_orders = min(POWER_USER_ORDERS, n_orders // 4)

    data: dict[str, list[tuple]] = {}

    # ---- accounts + users ------------------------------------------------
    rng = rng_for("accounts")
    accounts = []  # mutable lists; email filled after users exist
    business_ids = []
    for aid in range(1, n_accounts + 1):
        country = pick_country(rng)
        is_business = aid > 2 and rng.random() < 0.3
        created = rand_between(rng, dt.datetime(2019, 1, 1), BASE_DATE - dt.timedelta(days=30))
        plan = rng.choices(["business", "enterprise"], [80, 20])[0] if is_business else \
            rng.choices(["free", "plus"], [75, 25])[0]
        status = rng.choices(["active", "suspended", "closed"], [92, 3, 5])[0]
        tax_id = None
        name = None
        if is_business:
            name = f"{rng.choice(COMPANY_WORDS)} {rng.choice(COMPANY_KINDS)} {SUPPLIER_SUFFIX[country]}"
            tax_id = f"TEST-{country}-{digits(rng, 9)}"
            business_ids.append(aid)
        accounts.append([aid, rand_uuid(rng), name, None, is_business, plan, status, country, tax_id, created])
    # fixed, documented accounts
    accounts[0][1:10] = [accounts[0][1], "Juan Pérez", KNOWN_EMAIL, False, "plus", "active", "ES", None,
                         dt.datetime(2021, 6, 1, 9, 30, 0)]
    if n_accounts > 1:
        accounts[1][1:10] = [accounts[1][1], "María García", POWER_USER_EMAIL, False, "plus", "active", "ES",
                             None, dt.datetime(2019, 3, 15, 18, 5, 0)]

    rng = rng_for("users")
    users = []
    user_country = {}
    user_created = {}
    for uid in range(1, n_users + 1):
        if uid <= n_accounts:
            aid = uid  # the first user of each account is its owner
        else:
            aid = rng.choice(business_ids) if business_ids else rng.randrange(1, n_accounts + 1)
        acc = accounts[aid - 1]
        country = acc[7] if rng.random() < 0.9 else pick_country(rng)
        first, last = rng.choice(FIRST_NAMES), rng.choice(LAST_NAMES)
        email = f"{ascii_slug(first)}.{ascii_slug(last)}{uid}@{rng.choice(EMAIL_DOMAINS)}"
        acc_created = acc[9]
        created = acc_created if uid <= n_accounts else rand_between(rng, acc_created, BASE_DATE - dt.timedelta(days=7))
        phone = sample_phone(rng) if rng.random() < 0.8 else None
        birth = day(dt.date(1950, 1, 1) + dt.timedelta(days=rng.randrange(365 * 55))) if rng.random() < 0.7 else None
        last_login = ts(rand_between(rng, created, BASE_DATE)) if rng.random() < 0.85 else None
        users.append([uid, aid, rand_uuid(rng), email, first, last, phone, birth, rng.random() < 0.04,
                      rng.random() < 0.35, ts(created), last_login])
        user_country[uid] = country
        user_created[uid] = created
    users[0][3:8] = ["jperez@example.com", "Juan", "Pérez", "TEST-00000001", "1985-04-12"]
    if n_users > 1:
        users[1][3:8] = [POWER_USER_EMAIL, "María", "García", "TEST-00000002", "1979-11-30"]
        user_country[2] = "ES"
    user_country[1] = "ES"
    for acc in accounts:  # account email: company billing address, or the owner's email
        if acc[3] is not None:
            continue
        owner = users[acc[0] - 1]
        if acc[4]:
            acc[3] = f"billing@{ascii_slug(acc[2], '-')}-{acc[0]}.example.org"
        else:
            acc[2] = f"{owner[4]} {owner[5]}"
            acc[3] = owner[3]
    data["accounts"] = [tuple(a[:9]) + (ts(a[9]),) for a in accounts]
    data["users"] = [tuple(u) for u in users]

    # ---- addresses ---------------------------------------------------------
    rng = rng_for("addresses")
    addresses = []
    user_addresses: dict[int, list[int]] = {}
    for u in users:
        uid = u[0]
        n = 2 if uid in (1, POWER_USER_ID) else rng.choices([1, 2, 3], [60, 30, 10])[0]
        for i in range(n):
            country = user_country[uid] if i == 0 or rng.random() < 0.8 else pick_country(rng)
            city, lat, lon = rng.choice(COUNTRIES[country][3])
            line1 = f"Sample address {len(addresses) + 1}"
            line2 = rng.choice(["2º B", "Apt 4", "Floor 3", "Suite 210", "Bajo"]) if rng.random() < 0.3 else None
            aid = len(addresses) + 1
            addresses.append((aid, uid, ["Home", "Work", "Other"][i], f"{u[4]} {u[5]}", line1, line2, city,
                              f"TEST-{aid}", country, coord(lat + rng.uniform(-0.05, 0.05)),
                              coord(lon + rng.uniform(-0.05, 0.05)), i == 0,
                              ts(rand_between(rng, user_created[uid], BASE_DATE - dt.timedelta(days=1)))))
            user_addresses.setdefault(uid, []).append(aid)
    data["addresses"] = addresses

    # ---- categories ----------------------------------------------------------
    categories = []
    leaves = []  # (id, top-level name, nouns)

    def add_category(name, children, parent_id, parent_slug, top, order):
        cid = len(categories) + 1
        slug = f"{parent_slug}/{ascii_slug(name, '-')}" if parent_slug else ascii_slug(name, '-')
        categories.append((cid, parent_id, name, slug, order))
        if children and isinstance(children[0], tuple):
            for i, (child, grand) in enumerate(children):
                add_category(child, grand, cid, slug, top or name, i + 1)
        elif children:
            leaves.append((cid, top or name, children))
        return cid

    deal_ids = []
    for i, (name, children) in enumerate(CATEGORY_TREE):
        cid = add_category(name, children, None, "", None, i + 1)
        if name == "Deals":
            deal_ids = [c[0] for c in categories if c[1] == cid]
    data["categories"] = categories

    # ---- suppliers --------------------------------------------------------------
    rng = rng_for("suppliers")
    suppliers = []
    seen_names = set()
    for sid in range(1, n_suppliers + 1):
        country = pick_country(rng)
        name = f"{rng.choice(SUPPLIER_WORDS)} {rng.choice(SUPPLIER_KINDS)} {SUPPLIER_SUFFIX[country]}"
        if name in seen_names:
            name = f"{name} ({sid})"
        seen_names.add(name)
        slug = ascii_slug(name.split(" (")[0].rsplit(" ", 1)[0], "-")
        website = f"https://www.{slug}-{sid}.example.org" if rng.random() < 0.5 else f"https://{slug}.example.com/?ref=sup{sid}"
        suppliers.append((sid, name, website, f"sales@{slug}-{sid}.example.org", sample_phone(rng)
                          if rng.random() < 0.9 else None, country, rng.random() < 0.2,
                          ts(rand_between(rng, dt.datetime(2017, 1, 1), dt.datetime(2023, 1, 1)))))
    data["suppliers"] = suppliers

    # ---- products + product_categories ---------------------------------------
    rng = rng_for("products")
    products = []
    product_price = {}
    product_categories = []
    for pid in range(1, n_products + 1):
        leaf_id, top, nouns = rng.choice(leaves)
        brand = rng.choice(BRANDS)
        name = f"{brand} {rng.choice(ADJECTIVES)} {rng.choice(nouns)}"
        lo, hi = PRICE_RANGE[top]
        raw = lo * (hi / lo) ** rng.random()
        price = money(int(raw) + rng.choice([0.99, 0.49, 0.0, 0.95]))
        sku = f"RT-{ascii_slug(top)[:3].upper()}-{pid:05d}"
        attrs = {"brand": brand, "color": rng.choice(COLORS)}
        if top == "Electronics":
            attrs["warranty_months"] = rng.choice([12, 24, 36])
        if rng.random() < 0.4:
            attrs["dimensions_cm"] = [rng.randrange(5, 120), rng.randrange(5, 120), rng.randrange(1, 60)]
        if rng.random() < 0.2:
            attrs["tags"] = rng.sample(["new", "bestseller", "eco", "limited", "gift"], 2)
        created = rand_between(rng, dt.datetime(2018, 1, 1), BASE_DATE - dt.timedelta(days=10))
        products.append((pid, sku, name, leaf_id, rng.randrange(1, n_suppliers + 1), price, "EUR",
                         f"https://cdn.example.com/img/products/{sku.lower()}.jpg", coord(rng.uniform(0.05, 25)),
                         rng.random() < 0.95, json.dumps(attrs, sort_keys=True, ensure_ascii=False), ts(created)))
        product_price[pid] = price
        cats = [leaf_id]
        for extra in deal_ids + [rng.choice(leaves)[0]]:
            if rng.random() < 0.12 and extra not in cats:
                cats.append(extra)
        product_categories.extend((pid, c) for c in sorted(cats))
    data["products"] = products
    data["product_categories"] = product_categories

    # ---- warehouse + stock -------------------------------------------------------
    data["warehouse"] = [(i + 1, *w[:5], w[5], w[6], w[7]) for i, w in enumerate(WAREHOUSES)]
    rng = rng_for("stock")
    stock = []
    for pid in range(1, n_products + 1):
        for wid in sorted(rng.sample(range(1, len(WAREHOUSES) + 1), rng.choice([1, 2, 3, 4]))):
            on_hand = rng.randrange(0, 500)
            stock.append((pid, wid, on_hand, min(on_hand, rng.randrange(0, 40)), rng.choice([5, 10, 20, 50]),
                          ts(rand_between(rng, BASE_DATE - dt.timedelta(days=60), BASE_DATE))))
    data["stock"] = stock

    # ---- orders, items, history, payments, shipments --------------------------
    rng = rng_for("orders")
    product_ids = list(range(1, n_products + 1))
    product_cum_weights = list(itertools.accumulate(min(rng.paretovariate(1.2), 50.0) for _ in product_ids))
    other_users = list(range(1, n_users + 1))
    other_users.remove(POWER_USER_ID)
    user_weights = [0.0 if rng.random() < 0.15 else min(rng.paretovariate(1.5), 8.0) for _ in other_users]
    owners = [POWER_USER_ID] * power_orders + rng.choices(other_users, user_weights if any(user_weights) else None, k=n_orders - power_orders)
    drafts = []
    for uid in owners:
        start = max(user_created[uid], dt.datetime(2020, 1, 1))
        placed = rand_between(rng, start, BASE_DATE - dt.timedelta(hours=1))
        drafts.append((placed, uid, rng.random()))
    drafts.sort(key=lambda d: (d[0], d[1], d[2]))

    orders, items, history, payments, shipments = [], [], [], [], []
    user_orders: dict[int, list[int]] = {}
    order_info = {}  # id -> (user_id, placed_at, status)
    for idx, (placed, uid, _) in enumerate(drafts):
        oid = ORDER_ID_START + idx
        addr = rng.choice(user_addresses[uid])
        country = addresses[addr - 1][8]
        _, currency, tax_rate, _ = COUNTRIES[country]
        fx = FX[currency]
        age_days = (BASE_DATE - placed).total_seconds() / 86400
        if age_days < 2:
            status = rng.choices(["pending", "paid", "cancelled"], [50, 45, 5])[0]
        elif age_days < 8:
            status = rng.choices(["paid", "shipped", "delivered", "cancelled"], [15, 45, 35, 5])[0]
        else:
            status = rng.choices(["delivered", "cancelled", "refunded"], [88, 7, 5])[0]
        n_items = rng.choices([1, 2, 3, 4, 5, 6], [40, 25, 15, 10, 6, 4])[0]
        subtotal = Decimal("0")
        for line_no in range(1, n_items + 1):
            pid = rng.choices(product_ids, cum_weights=product_cum_weights)[0]
            qty = rng.choices([1, 2, 3, 4], [70, 20, 7, 3])[0]
            unit = money(product_price[pid] * fx)
            gross = unit * qty
            discount = money(gross * Decimal(rng.choice(["0.05", "0.10", "0.15", "0.20"]))) if rng.random() < 0.15 else money(0)
            line_total = gross - discount
            subtotal += line_total
            items.append((oid, line_no, pid, qty, unit, discount, line_total))
        shipping = money(0) if subtotal >= 50 * fx else money(Decimal("4.99") * fx)
        tax = money(subtotal * Decimal(tax_rate))
        total = subtotal + shipping + tax
        notes = rng.choice(ORDER_NOTES) if rng.random() < 0.08 else None

        # status timeline
        t = placed
        timeline = [("pending", t, "customer")]
        paid_at = None
        if status != "pending" and not (status == "cancelled" and rng.random() < 0.5):
            t = t + dt.timedelta(minutes=rng.randrange(1, 90))
            paid_at = t
            timeline.append(("paid", t, "system"))
        shipped_at = delivered_at = None
        if status in ("shipped", "delivered", "refunded"):
            t = t + dt.timedelta(hours=rng.randrange(4, 60))
            shipped_at = t
            timeline.append(("shipped", t, f"warehouse:{rng.choice(WAREHOUSES)[0]}"))
            if status in ("delivered", "refunded"):
                t = t + dt.timedelta(hours=rng.randrange(18, 120))
                delivered_at = t
                timeline.append(("delivered", t, "carrier"))
        if status in ("cancelled", "refunded"):
            t = t + dt.timedelta(hours=rng.randrange(1, 200))
            timeline.append((status, t, rng.choice(["customer", f"support:agent{rng.randrange(1, 25)}"])))
        if t > BASE_DATE:  # keep everything in the past
            shift = t - BASE_DATE + dt.timedelta(minutes=1)
            timeline = [(s, when - shift, who) for s, when, who in timeline]
            placed = timeline[0][1]
            paid_at = paid_at - shift if paid_at else None
            shipped_at = shipped_at - shift if shipped_at else None
            delivered_at = delivered_at - shift if delivered_at else None
        for s, when, who in timeline:
            history.append((oid, s, ts(when), who, "Requested by customer" if s == "cancelled" and who == "customer" else None))

        orders.append((oid, rand_uuid(rng), f"RT-{placed.year}-{oid:07d}", uid, addr, status,
                       rng.choices(["web", "ios", "android", "marketplace"], [55, 20, 20, 5])[0], currency,
                       subtotal, shipping, tax, total, rng.random() < 0.05, notes, ts(placed), ts(timeline[-1][1])))
        user_orders.setdefault(uid, []).append(oid)
        order_info[oid] = (uid, placed, status)

        # payments
        method = rng.choices(["card", "paypal", "bank_transfer", "apple_pay"], [60, 20, 8, 12])[0]

        def payment(st, created, captured):
            return (len(payments) + 1, oid, rand_uuid(rng),
                    f"{'ch' if method in ('card', 'apple_pay') else 'tx'}_{rng.getrandbits(96):024x}", method, st,
                    total, currency, digits(rng, 4) if method == "card" else None, ts(created),
                    ts(captured) if captured else None)

        if paid_at is not None:
            if rng.random() < 0.05:
                payments.append(payment("failed", placed + dt.timedelta(seconds=30), None))
            final = "refunded" if status in ("refunded", "cancelled") else "captured"
            payments.append(payment(final, paid_at - dt.timedelta(seconds=20), paid_at))
        elif status == "pending" and rng.random() < 0.6:
            payments.append(payment("authorized", placed + dt.timedelta(seconds=40), None))
        elif status == "cancelled":
            payments.append(payment("failed", placed + dt.timedelta(seconds=40), None))

        # shipments
        if shipped_at is not None:
            carrier = rng.choice(CARRIERS[country])
            tracking = f"{ascii_slug(carrier)[:3].upper()}{digits(rng, 12)}"
            ship_status = "delivered" if delivered_at else "in_transit"
            if status == "refunded" and rng.random() < 0.5:
                ship_status = "returned"
            shipments.append((len(shipments) + 1, oid, carrier, tracking,
                              f"https://track.example.com/{ascii_slug(carrier, '-')}/{tracking}", ship_status,
                              coord(rng.uniform(0.2, 30)), ts(shipped_at),
                              day((shipped_at + dt.timedelta(days=rng.randrange(1, 6))).date()),
                              ts(delivered_at) if delivered_at else None))

    data["orders"] = orders
    data["order_items"] = items
    data["order_status_history"] = history
    data["payments"] = payments
    data["shipments"] = shipments

    # ---- reviews -----------------------------------------------------------------
    rng = rng_for("reviews")
    delivered = [o for o in orders if o[5] == "delivered"]
    items_by_order: dict[int, list[tuple]] = {}
    for it in items:
        items_by_order.setdefault(it[0], []).append(it)
    reviews = []
    for _ in range(n_reviews):
        if delivered and rng.random() < 0.7:
            o = rng.choice(delivered)
            it = rng.choice(items_by_order[o[0]])
            uid, pid, verified = o[3], it[2], True
            created = rand_between(rng, parse_ts(o[15]), min(parse_ts(o[15]) + dt.timedelta(days=60), BASE_DATE))
        else:
            uid, pid, verified = rng.randrange(1, n_users + 1), rng.randrange(1, n_products + 1), False
            created = rand_between(rng, user_created[uid], BASE_DATE)
        rating = rng.choices([1, 2, 3, 4, 5], [6, 6, 13, 30, 45])[0]
        body = " ".join(rng.sample(REVIEW_BODIES, rng.choice([1, 2, 3])))
        reviews.append([created, pid, uid, rating, rng.choice(REVIEW_TITLES[rating]), body, verified,
                        rng.choices([0, 1, 2, 5, 12], [50, 20, 15, 10, 5])[0]])
    reviews.sort(key=lambda r: (r[0], r[1], r[2]))
    data["reviews"] = [(i + 1, r[1], r[2], r[3], r[4], r[5], r[6], r[7], ts(r[0])) for i, r in enumerate(reviews)]

    # ---- support tickets ----------------------------------------------------------
    rng = rng_for("support_tickets")
    drafts = []
    for _ in range(n_tickets):
        if rng.random() < 0.1:  # guest contact, no user
            uid = None
            opened = rand_between(rng, dt.datetime(2021, 1, 1), BASE_DATE - dt.timedelta(hours=2))
            email = f"guest.{digits(rng, 6)}@{rng.choice(EMAIL_DOMAINS)}"
            account_id = order_id = None
        else:
            uid = rng.randrange(1, n_users + 1)
            account_id = users[uid - 1][1]
            email = users[uid - 1][3] if rng.random() < 0.9 else accounts[account_id - 1][3]
            order_id = rng.choice(user_orders[uid]) if uid in user_orders and rng.random() < 0.6 else None
            start = order_info[order_id][1] if order_id else max(user_created[uid], dt.datetime(2021, 1, 1))
            opened = rand_between(rng, start, BASE_DATE - dt.timedelta(hours=1))
        drafts.append((opened, uid, account_id, order_id, email, rng.random()))
    # Juan Pérez's tickets: contact_email is the account's billing email (KNOWN_EMAIL)
    juan_orders = user_orders.get(1, [])
    drafts.append((dt.datetime(2024, 2, 3, 10, 15, 0), 1, 1, juan_orders[0] if juan_orders else None, KNOWN_EMAIL, 0.1))
    drafts.append((dt.datetime(2025, 7, 21, 16, 42, 0), 1, 1, None, KNOWN_EMAIL, 0.2))
    drafts.append((dt.datetime(2025, 11, 28, 8, 5, 0), None, 1, None, KNOWN_EMAIL, 0.3))
    drafts.sort(key=lambda d: (d[0], d[4], d[5]))
    tickets = []
    for i, (opened, uid, account_id, order_id, email, _) in enumerate(drafts):
        age = (BASE_DATE - opened).days
        status = rng.choices(["open", "pending"], [60, 40])[0] if age < 5 else \
            rng.choices(["resolved", "closed", "open"], [55, 43, 2])[0]
        closed = None
        if status in ("resolved", "closed"):
            closed = min(opened + dt.timedelta(hours=rng.randrange(1, 240)), BASE_DATE - dt.timedelta(minutes=5))
        tickets.append((i + 1, rand_uuid(rng), account_id, uid, order_id, email, rng.choice(TICKET_SUBJECTS), status,
                        rng.choices(["low", "normal", "high", "urgent"], [25, 50, 20, 5])[0],
                        rng.choice(["email", "chat", "phone", "web"]), ts(opened), ts(closed) if closed else None,
                        rng.choice([1, 2, 3, 4, 5, 5, 4]) if closed and rng.random() < 0.6 else None))
    data["support_tickets"] = tickets
    return data


# --------------------------------------------------------------------------
# Writers
# --------------------------------------------------------------------------


def sqlite_value(token: str, v):
    if v is None:
        return None
    if token == "bool":
        return 1 if v else 0
    if token == "money":
        return float(v)
    return v


def write_sqlite(data, path: Path) -> None:
    tmp = path.with_name(path.name + ".tmp")
    if tmp.exists():
        tmp.unlink()
    con = sqlite3.connect(tmp)
    con.execute("PRAGMA foreign_keys = ON")
    with con:
        for t in SCHEMA:
            con.execute(create_table_sql(t, "sqlite", inline_fks=True))
        for t in SCHEMA:
            tokens = t.col_types()
            cols = ", ".join(q(c, "sqlite") for c in t.col_names())
            marks = ", ".join("?" for _ in tokens)
            con.executemany(
                f"INSERT INTO {q(t.name, 'sqlite')} ({cols}) VALUES ({marks})",
                ([sqlite_value(tok, v) for tok, v in zip(tokens, row)] for row in data[t.name]),
            )
        for t in SCHEMA:
            for stmt in index_sql(t, "sqlite"):
                con.execute(stmt)
    bad = con.execute("PRAGMA foreign_key_check").fetchall()
    if bad:
        raise SystemExit(f"foreign key violations: {bad[:5]}")
    con.execute("ANALYZE")
    con.commit()
    con.close()
    tmp.replace(path)  # atomically overwrite any previous file


def literal(engine: str, token: str, v) -> str:
    if v is None:
        return "NULL"
    kind = token.partition(":")[0]
    if kind == "bool":
        if engine in ("sqlite", "mssql"):
            return "1" if v else "0"
        return "TRUE" if v else "FALSE"
    if kind in ("int", "bigint", "smallint"):
        return str(int(v))
    if kind == "money":
        return str(v)
    if kind == "double":
        return repr(float(v))
    s = str(v)
    if kind == "timestamp" and engine == "mssql":
        s = s.replace(" ", "T")  # ISO 8601, independent of SET DATEFORMAT / language
    s = s.replace("'", "''")
    if engine == "mysql":
        s = s.replace("\\", "\\\\")
    prefix = "N" if engine == "mssql" and kind in ("varchar", "text", "json") else ""
    return f"{prefix}'{s}'"


def chunks(rows, n):
    for i in range(0, len(rows), n):
        yield rows[i:i + n]


def emit_sql(data, engine: str, path: Path, seed: int, scale: float) -> None:
    batch = 500 if engine == "mssql" else 1000
    go = "\nGO" if engine == "mssql" else ""
    out = [f"-- Rowtrail sample data for {engine}. GENERATED by dev/make_sample.py "
           f"(seed={seed}, scale={scale}); do not edit.", ""]
    if engine == "postgres":
        out += ["SET client_encoding = 'UTF8';", "BEGIN;"]
    elif engine == "mysql":
        out += ["SET NAMES utf8mb4;", "SET time_zone = '+00:00';"]
    elif engine == "mssql":
        out += [
            "SET NOCOUNT ON;", "GO",
            "SET XACT_ABORT ON;", "BEGIN TRANSACTION;", "GO",
        ]
    elif engine == "sqlite":
        out += ["PRAGMA foreign_keys = ON;", "BEGIN;"]
    out.append("")
    for t in SCHEMA:
        out.append(create_table_sql(t, engine, inline_fks=(engine == "sqlite")) + go)
        out.extend(inferred_comments(t))
    out.append("")
    if engine == "mysql":
        out.append("START TRANSACTION;")
    for t in SCHEMA:
        tokens = t.col_types()
        cols = ", ".join(q(c, engine) for c in t.col_names())
        for part in chunks(data[t.name], batch):
            values = ",\n".join("(" + ", ".join(literal(engine, tok, v) for tok, v in zip(tokens, row)) + ")"
                                for row in part)
            out.append(f"INSERT INTO {tname(t.name, engine)} ({cols}) VALUES\n{values};{go}")
    if engine == "mysql":
        out.append("COMMIT;")
    out.append("")
    if engine != "sqlite":
        for t in SCHEMA:
            out.extend(s + go for s in add_fk_sql(t, engine))
    for t in SCHEMA:
        out.extend(s + go for s in index_sql(t, engine))
    if engine in ("postgres", "sqlite", "mssql"):
        out.append("COMMIT;" + go)
    out.append("")
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=path.parent) as tmp_dir:
        tmp = Path(tmp_dir) / path.name
        tmp.write_text("\n".join(out), encoding="utf-8", newline="\n")
        tmp.replace(path)


def write_generic_schema(path: Path) -> None:
    out = [
        "-- Rowtrail sample schema (portable DDL). GENERATED by `python3 dev/make_sample.py --emit-sql`;",
        "-- do not edit by hand. Dialect-specific DDL + data: dev/sql/<engine>.sql (gitignored).",
        "--",
        "-- Type mapping per engine (sqlite / postgres / mysql / mssql):",
        "--   VARCHAR(n)        -> VARCHAR / VARCHAR / VARCHAR / NVARCHAR(n)",
        "--   TEXT              -> TEXT / TEXT / TEXT / NVARCHAR(MAX)",
        "--   TIMESTAMP         -> TIMESTAMP / TIMESTAMP / DATETIME / DATETIME2(0)",
        "--   BOOLEAN           -> BOOLEAN (0/1) / BOOLEAN / BOOLEAN (TINYINT(1)) / BIT",
        "--   DOUBLE PRECISION  -> REAL / DOUBLE PRECISION / DOUBLE / FLOAT",
        "--   CHAR(36) uuid     -> CHAR(36) / UUID / CHAR(36) / UNIQUEIDENTIFIER",
        "--   TEXT json         -> TEXT / JSONB / JSON / NVARCHAR(MAX)   (products.attributes)",
        "--   DECIMAL(12,2), DATE, INTEGER, BIGINT, SMALLINT, CHAR(n): same everywhere",
        "-- Real FOREIGN KEY constraints are declared below; inferred-only relations are listed as comments.",
        "",
    ]
    for t in SCHEMA:
        out.append(f"-- {t.name}: {t.comment}")
        uuid_cols = [c for c, tok, _ in t.columns if tok == "uuid"]
        json_cols = [c for c, tok, _ in t.columns if tok == "json"]
        if uuid_cols:
            out.append(f"--   uuid columns: {', '.join(uuid_cols)}")
        if json_cols:
            out.append(f"--   json columns: {', '.join(json_cols)}")
        out.append(create_table_sql(t, "generic", inline_fks=True))
        out.extend(inferred_comments(t))
        out.extend(index_sql(t, "generic"))
        out.append("")
    path.write_text("\n".join(out), encoding="utf-8", newline="\n")


# --------------------------------------------------------------------------
# Verification
# --------------------------------------------------------------------------


def data_digest(path: Path) -> str:
    con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    h = hashlib.sha256()
    for line in con.iterdump():
        h.update(line.encode("utf-8"))
        h.update(b"\n")
    con.close()
    return h.hexdigest()


def verify(path: Path) -> list[str]:
    """Check the documented invariants; return a human-readable report (raises on failure)."""
    con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    report = []
    failures = []

    def check(ok, msg):
        report.append(("ok   " if ok else "FAIL ") + msg)
        if not ok:
            failures.append(msg)

    counts = {t.name: con.execute(f'SELECT COUNT(*) FROM "{t.name}"').fetchone()[0] for t in SCHEMA}
    report.append("row counts: " + ", ".join(f"{k}={v}" for k, v in counts.items()))
    report.append(f"total rows: {sum(counts.values())}")
    check(not con.execute("PRAGMA foreign_key_check").fetchall(), "PRAGMA foreign_key_check is clean")

    for t in SCHEMA:
        for kind, rels in (("fk", t.fks), ("inferred", t.inferred)):
            for col, ref, refcol in rels:
                orphans = con.execute(
                    f'SELECT COUNT(*) FROM "{t.name}" s LEFT JOIN "{ref}" r ON r."{refcol}" = s."{col}" '
                    f'WHERE s."{col}" IS NOT NULL AND r."{refcol}" IS NULL').fetchone()[0]
                used = con.execute(f'SELECT COUNT(*) FROM "{t.name}" WHERE "{col}" IS NOT NULL').fetchone()[0]
                check(orphans == 0 and used > 0, f"{kind:8} {t.name}.{col} -> {ref}.{refcol}: {used} refs, {orphans} orphans")

    # the known email: exactly accounts.email + support_tickets.contact_email
    hits = []
    for t in SCHEMA:
        for col, tok, _ in t.columns:
            if tok.startswith("varchar") or tok == "text":
                n = con.execute(f'SELECT COUNT(*) FROM "{t.name}" WHERE "{col}" = ?', (KNOWN_EMAIL,)).fetchone()[0]
                if n:
                    hits.append(f"{t.name}.{col}")
    check(hits == ["accounts.email", "support_tickets.contact_email"], f"{KNOWN_EMAIL} found only in {hits}")
    acc = con.execute("SELECT id, public_id FROM accounts WHERE email = ?", (KNOWN_EMAIL,)).fetchall()
    tk = con.execute("SELECT id, external_ref, user_id, order_id FROM support_tickets WHERE contact_email = ? ORDER BY id",
                     (KNOWN_EMAIL,)).fetchall()
    report.append(f"  accounts rows: {acc}")
    report.append(f"  support_tickets rows (id, external_ref, user_id, order_id): {tk}")

    top = con.execute("SELECT user_id, COUNT(*) c FROM orders GROUP BY user_id ORDER BY c DESC, user_id LIMIT 2").fetchall()
    check(con.execute("SELECT COUNT(*) FROM orders WHERE user_id = ?", (POWER_USER_ID,)).fetchone()[0] == min(POWER_USER_ORDERS, counts["orders"] // 4),
          f"user {POWER_USER_ID} has the reserved order count; top two (user_id, orders) = {top}")
    one = con.execute("SELECT id, public_id, order_number, total_amount, currency FROM orders "
                      "WHERE user_id = 1 ORDER BY id LIMIT 1").fetchone()
    report.append(f"  first order of user 1 (id, public_id, order_number, total, currency): {one}")
    report.append(f"  user 1: {con.execute('SELECT id, public_id, email FROM users WHERE id = 1').fetchone()}")
    report.append(f"  user {POWER_USER_ID}: {con.execute('SELECT id, public_id, email FROM users WHERE id = ?', (POWER_USER_ID,)).fetchone()}")
    report.append(f"  payment 1: {con.execute('SELECT id, order_id, external_ref FROM payments WHERE id = 1').fetchone()}")
    dup = con.execute("SELECT COUNT(*) FROM (SELECT order_id, line_no FROM order_items GROUP BY 1, 2 HAVING COUNT(*) > 1)").fetchone()[0]
    check(dup == 0, "order_items (order_id, line_no) unique")
    mismatch = con.execute(
        "SELECT COUNT(*) FROM orders o JOIN (SELECT order_id, SUM(line_total) s FROM order_items GROUP BY 1) i "
        "ON i.order_id = o.id WHERE abs(i.s - o.subtotal_amount) > 0.005").fetchone()[0]
    check(mismatch == 0, "orders.subtotal_amount = SUM(order_items.line_total)")
    future = con.execute("SELECT COUNT(*) FROM order_status_history WHERE changed_at > ?", (ts(BASE_DATE),)).fetchone()[0]
    check(future == 0, f"no timestamps after {ts(BASE_DATE)} in order_status_history")
    con.close()
    if failures:
        raise SystemExit("verification failed:\n" + "\n".join(report))
    return report


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="Generate Rowtrail's deterministic sample database.")
    p.add_argument("--out", type=Path, default=DEV_DIR / "sample.db", help="SQLite output (default: dev/sample.db)")
    p.add_argument("--seed", type=int, default=DEFAULT_SEED, help=f"PRNG seed (default: {DEFAULT_SEED})")
    p.add_argument("--scale", type=float, default=1.0, help="multiply the default sizes (default: 1.0)")
    p.add_argument("--emit-sql", nargs="*", metavar="ENGINE",
                   help="also write <sql-dir>/<engine>.sql for the given engines (default: all) "
                        "and refresh dev/sample_schema.sql")
    p.add_argument("--sql-dir", type=Path, default=DEV_DIR / "sql", help="output dir for --emit-sql (default: dev/sql)")
    p.add_argument("--verify", action="store_true", help="check the documented invariants after generating")
    p.add_argument("--digest", action="store_true", help="print a SHA-256 of the SQLite dump")
    args = p.parse_args(argv)
    if any(engine not in ENGINES for engine in args.emit_sql or []):
        p.error("--emit-sql engines: " + ", ".join(ENGINES))
    if args.scale <= 0:
        p.error("--scale must be positive")

    t0 = time.perf_counter()
    data = generate(args.seed, args.scale)
    t1 = time.perf_counter()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    write_sqlite(data, args.out)
    t2 = time.perf_counter()
    total = sum(len(v) for v in data.values())
    print(f"wrote {args.out} ({total} rows in {len(SCHEMA)} tables; generate {t1 - t0:.1f}s, sqlite {t2 - t1:.1f}s)")
    if args.emit_sql is not None:
        for engine in args.emit_sql or ENGINES:
            path = args.sql_dir / f"{engine}.sql"
            emit_sql(data, engine, path, args.seed, args.scale)
            print(f"wrote {path} ({path.stat().st_size / 1e6:.1f} MB)")
        write_generic_schema(DEV_DIR / "sample_schema.sql")
        print(f"wrote {DEV_DIR / 'sample_schema.sql'}")
    if args.verify:
        print("\n".join(verify(args.out)))
    if args.digest:
        print(f"sha256(dump) = {data_digest(args.out)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
