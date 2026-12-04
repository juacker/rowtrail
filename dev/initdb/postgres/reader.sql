-- Credentials in this file are for local development only.
CREATE ROLE sample_reader LOGIN PASSWORD 'SampleReader2026';
GRANT CONNECT ON DATABASE rowtrail TO sample_reader;
GRANT USAGE ON SCHEMA public TO sample_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO sample_reader;
