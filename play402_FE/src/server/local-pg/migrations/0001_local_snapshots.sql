CREATE SCHEMA play402_local_v1;

CREATE TABLE play402_local_v1.migrations (
  version integer PRIMARY KEY CHECK (version = 1),
  digest text NOT NULL CHECK (length(digest) = 64)
);

CREATE TABLE play402_local_v1.snapshots (
  scope_key text NOT NULL CHECK (length(scope_key) BETWEEN 1 AND 1024),
  namespace text NOT NULL CHECK (namespace ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  record_id text NOT NULL CHECK (record_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  revision bigint NOT NULL CHECK (revision BETWEEN 0 AND 9007199254740991),
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  PRIMARY KEY (scope_key, namespace, record_id)
);

REVOKE ALL ON SCHEMA play402_local_v1 FROM PUBLIC;
GRANT USAGE ON SCHEMA play402_local_v1 TO play402_app;
GRANT SELECT, INSERT, UPDATE ON play402_local_v1.snapshots TO play402_app;
GRANT SELECT ON play402_local_v1.migrations TO play402_app;
