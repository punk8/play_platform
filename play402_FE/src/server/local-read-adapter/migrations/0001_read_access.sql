CREATE SCHEMA play402_read_access_v1;

CREATE TABLE play402_read_access_v1.migrations (
  version integer PRIMARY KEY CHECK (version = 1),
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$')
);

CREATE TABLE play402_read_access_v1.access_states (
  realm_key text PRIMARY KEY CHECK (length(realm_key) BETWEEN 1 AND 2048),
  config_digest text NOT NULL CHECK (config_digest ~ '^[a-f0-9]{64}$'),
  revision bigint NOT NULL CHECK (revision BETWEEN 0 AND 9007199254740991),
  state jsonb NOT NULL CHECK (jsonb_typeof(state) = 'object')
);

REVOKE ALL ON SCHEMA play402_read_access_v1 FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA play402_read_access_v1 FROM PUBLIC;
GRANT USAGE ON SCHEMA play402_read_access_v1 TO play402_app;
GRANT SELECT, INSERT, UPDATE ON play402_read_access_v1.access_states TO play402_app;
GRANT SELECT ON play402_read_access_v1.migrations TO play402_app;
