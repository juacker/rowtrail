#!/bin/sh
# Credentials in this file are for local development only.
set -eu
sqlcmd() {
    /opt/mssql-tools18/bin/sqlcmd -S mssql -U sa -C -b "$@"
}
sqlcmd -Q "IF DB_ID('rowtrail') IS NULL EXEC('CREATE DATABASE rowtrail')"
# All fixture DDL and data commit together. An interrupted import can be retried.
loaded=$(sqlcmd -d rowtrail -h -1 -W -Q "SET NOCOUNT ON; SELECT CASE WHEN OBJECT_ID('dbo.orders','U') IS NULL THEN 0 ELSE 1 END")
if [ "$(echo "$loaded" | tr -d '[:space:]')" = 0 ]; then
    sqlcmd -d rowtrail -i /seed/mssql.sql
fi
# Any login can create #temp tables in tempdb. Revoking CONNECT on tempdb would prevent it,
# but Microsoft advises against that because many operations need tempdb.
# https://learn.microsoft.com/en-us/sql/relational-databases/databases/tempdb-database#permissions
sqlcmd -d rowtrail -Q "IF SUSER_ID('sample_reader') IS NULL CREATE LOGIN sample_reader WITH PASSWORD = 'SampleReader2026';
IF USER_ID('sample_reader') IS NULL CREATE USER sample_reader FOR LOGIN sample_reader;
IF IS_ROLEMEMBER('db_datareader','sample_reader') = 0 ALTER ROLE db_datareader ADD MEMBER sample_reader;"

# Dev-only account for future writable-account warning tests. Currently unused.
sqlcmd -d rowtrail -Q "IF SUSER_ID('sample_writer') IS NULL CREATE LOGIN sample_writer WITH PASSWORD = 'SampleWriter2026';
IF USER_ID('sample_writer') IS NULL CREATE USER sample_writer FOR LOGIN sample_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON SCHEMA::dbo TO sample_writer;"
