-- Credentials in this file are for local development only.
CREATE ROLE sample_reader LOGIN PASSWORD 'SampleReader2026';
GRANT CONNECT ON DATABASE rowtrail TO sample_reader;
GRANT USAGE ON SCHEMA public TO sample_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO sample_reader;
REVOKE TEMPORARY ON DATABASE rowtrail FROM PUBLIC, sample_reader;
-- Clients can override this session default. Rowtrail enforces its own read-only guard.
ALTER ROLE sample_reader SET default_transaction_read_only = on;

-- Dev-only account for future writable-account warning tests. Currently unused.
CREATE ROLE sample_writer LOGIN PASSWORD 'SampleWriter2026';
GRANT CONNECT ON DATABASE rowtrail TO sample_writer;
GRANT USAGE ON SCHEMA public TO sample_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO sample_writer;
