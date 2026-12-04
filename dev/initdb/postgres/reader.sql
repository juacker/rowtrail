-- Credentials in this file are for local development only.
CREATE ROLE sample_reader LOGIN PASSWORD 'SampleReader2026';
GRANT CONNECT ON DATABASE rowtrail TO sample_reader;
GRANT USAGE ON SCHEMA public TO sample_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO sample_reader;
REVOKE TEMPORARY ON DATABASE rowtrail FROM PUBLIC, sample_reader;
REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;
REVOKE CONNECT ON DATABASE template1 FROM PUBLIC;
-- Large-object creation has no privilege of its own.
REVOKE EXECUTE ON FUNCTION pg_catalog.lo_create(oid), pg_catalog.lo_creat(integer),
    pg_catalog.lo_from_bytea(oid, bytea) FROM PUBLIC;
-- Clients can override the default per session, or persist it with ALTER ROLE ... SET.
-- Database privileges enforce the account restrictions.
ALTER ROLE sample_reader SET default_transaction_read_only = on;

-- Dev-only account for future writable-account warning tests. Currently unused.
CREATE ROLE sample_writer LOGIN PASSWORD 'SampleWriter2026';
GRANT CONNECT ON DATABASE rowtrail TO sample_writer;
GRANT USAGE ON SCHEMA public TO sample_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO sample_writer;
