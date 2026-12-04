-- Credentials in this file are for local development only.
CREATE USER 'sample_reader'@'%' IDENTIFIED BY 'SampleReader2026';
-- SELECT excludes CREATE TEMPORARY TABLES.
-- https://dev.mysql.com/doc/refman/8.4/en/privileges-provided.html#priv_create-temporary-tables
GRANT SELECT ON rowtrail.* TO 'sample_reader'@'%';

-- Dev-only account for future writable-account warning tests. Currently unused.
CREATE USER 'sample_writer'@'%' IDENTIFIED BY 'SampleWriter2026';
GRANT SELECT, INSERT, UPDATE, DELETE ON rowtrail.* TO 'sample_writer'@'%';
