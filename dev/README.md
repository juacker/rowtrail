# Sample databases

Use this synthetic e-commerce dataset to exercise search, schema inference and graph expansion. One Python generator supplies the rows and schema for all four engines. Dates are relative to January 1, 2026. Email addresses and URLs use reserved example domains. Addresses, tax IDs and telephone values use fixture identifiers.

## Generate from the repository root

```sh
python3 dev/make_sample.py --verify --digest --emit-sql
```

Python 3.10+ and its standard library are sufficient. The command generates `dev/sample.db`, checks relations, search hits and totals, and prints the SQLite dump digest. It also writes dialect-specific schema and data under `dev/sql/` and refreshes the tracked `dev/sample_schema.sql`. The default seed is `20260101` and the default scale is `1`. For a smaller dataset use `--scale 0.1`. To reproduce the same values use the same Python version, seed and scale. The reference values below use Python 3.14.10 and default arguments.

## Schema and relation ground truth

The fixture contains accounts and their users, a categorized catalog with supplier and warehouse inventory, and the order lifecycle from line items through payments, shipping, reviews and support. The table below lists all 21 relations, grouped by source. Each destination column is the target table's `id`. Case is significant in `supplierId` and `ProductID`.

| Table | Rows | Declared foreign keys | Naming convention only |
|---|---:|---|---|
| `accounts` | 1,500 | — | — |
| `users` | 5,000 | `account_id` → `accounts` | — |
| `addresses` | 7,510 | — | `user_id` → `users` |
| `categories` | 45 | `parent_id` → `categories` | — |
| `suppliers` | 120 | — | — |
| `products` | 2,000 | `category_id` → `categories` | `supplierId` → `suppliers` |
| `product_categories` | 2,705 | `product_id` → `products`<br>`category_id` → `categories` | — |
| `warehouse` | 8 | — | — |
| `stock` | 4,998 | `product_id` → `products` | `warehouse_id` → `warehouse` |
| `orders` | 40,000 | `user_id` → `users`<br>`shipping_address_id` → `addresses` | — |
| `order_items` | 91,412 | `order_id` → `orders` | `product_id` → `products` |
| `order_status_history` | 155,680 | — | `order_id` → `orders` |
| `payments` | 41,890 | `order_id` → `orders` | — |
| `shipments` | 36,635 | — | `order_id` → `orders` |
| `reviews` | 12,000 | `user_id` → `users` | `ProductID` → `products` |
| `support_tickets` | 3,003 | `user_id` → `users` | `account_id` → `accounts`<br>`order_id` → `orders` |

`product_categories`, `stock` and `order_items` have composite primary keys. `order_status_history` has no primary key and its `order_id` is an integer pointing to a bigint. `warehouse` deliberately uses a singular name. `payments.processor_id` is an external identifier with no matching table. Native UUID, JSON, boolean and timestamp types vary per engine. See `sample_schema.sql` for the type mappings and indexes.

## Known values

- Exact search for `juan.perez@example.com` finds `accounts.email` on account `1` (UUID `6d58c097-4676-45c9-96fe-fdf537d3a57e`) and `support_tickets.contact_email` on tickets `561`, `1538` and `2359`. User `1` logs in as `jperez@example.com`.
- User `2`, `maria.garcia@example.com`, has exactly 300 orders. Expand this user's orders to exercise grouped neighbors and pagination.
- Order `102099` for user `1` has number `RT-2022-0102099`, UUID `01795cc7-b263-42a6-aebd-1501fdeadf35` and a total of EUR 118.10.

## Run the server engines

Run the generation command above before starting Compose. The dump files must exist under `dev/sql/`. Docker Compose uses named volumes and binds the ports to loopback. The SQL Server Developer image targets x86-64 Linux. Starting it accepts Microsoft's SQL Server container EULA. All passwords here are fixed, local development credentials.

```sh
alias sample='docker compose -f dev/docker-compose.yml'
sample up -d
sample ps -a
sample logs mssql-init
```

Wait for `postgres` and `mysql` to become healthy and `mssql-init` to exit with code 0. SQL Server's health check establishes server readiness before the one-shot importer starts. PostgreSQL and MySQL run their init scripts on an empty data volume. SQL Server imports in a transaction and skips a completed import on restart.

| Engine | Rowtrail URL |
|---|---|
| SQLite (relative to repository root) | `sqlite://dev/sample.db` |
| PostgreSQL | `postgres://sample_reader:SampleReader2026@127.0.0.1:15432/rowtrail` |
| MySQL | `mysql://sample_reader:SampleReader2026@127.0.0.1:13306/rowtrail` |
| SQL Server | `mssql://sample_reader:SampleReader2026@127.0.0.1:11433/rowtrail` |

The three server URLs use SELECT-only fixture accounts. The corresponding bootstrap administrators (`postgres`, `root`, `sa`) use `SampleAdmin2026`.

### Check each engine

Run from the repository root in the same shell. The SQLite command uses the optional `sqlite3` CLI. The three server commands use clients inside the containers.

```sh
sqlite3 -readonly dev/sample.db < dev/check.sql
sample exec -T -e PGPASSWORD=SampleReader2026 postgres psql -v ON_ERROR_STOP=1 -h 127.0.0.1 -U sample_reader -d rowtrail < dev/check.sql
sample exec -T -e MYSQL_PWD=SampleReader2026 mysql mysql -h 127.0.0.1 -u sample_reader rowtrail < dev/check.sql
sample exec -T -e SQLCMDPASSWORD=SampleReader2026 mssql /opt/mssql-tools18/bin/sqlcmd -S localhost -C -U sample_reader -d rowtrail -b < dev/check.sql
```

Each engine should report the 16 table counts above (404,506 rows in total), followed by the account UUID, three ticket IDs, 300 orders and the order details listed under **Known values**. The SQLite CLI prints the order total as `118.1`. SQL Server displays UUIDs in uppercase.

### Teardown or reload

```sh
docker compose -f dev/docker-compose.yml down -v
```

This deletes all three sample volumes. To load a new seed or recover from a failed first import, regenerate the dumps and start the services on fresh volumes.
