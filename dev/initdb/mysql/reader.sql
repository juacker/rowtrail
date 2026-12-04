CREATE USER 'sample_reader'@'%' IDENTIFIED BY 'SampleReader2026';
GRANT SELECT ON rowtrail.* TO 'sample_reader'@'%';
