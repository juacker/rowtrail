-- Credentials in this file are for local development only.
CREATE USER 'sample_reader'@'%' IDENTIFIED BY 'SampleReader2026';
GRANT SELECT ON rowtrail.* TO 'sample_reader'@'%';
