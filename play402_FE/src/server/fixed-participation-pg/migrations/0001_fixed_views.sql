CREATE SCHEMA play402_fixed_views_v1 AUTHORIZATION play402_owner;

CREATE TABLE play402_fixed_views_v1.migrations (
  version integer PRIMARY KEY CHECK (version = 1),
  digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$')
);

CREATE TABLE play402_fixed_views_v1.view_states (
  realm_slot integer PRIMARY KEY CHECK (realm_slot BETWEEN 1 AND 128),
  realm_id text NOT NULL UNIQUE CHECK (length(realm_id) BETWEEN 1 AND 128 AND realm_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  config_digest text NOT NULL CHECK (config_digest ~ '^[a-f0-9]{64}$'),
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  state_digest text NOT NULL CHECK (state_digest ~ '^[a-f0-9]{64}$'),
  state_text text NOT NULL CHECK (octet_length(state_text) BETWEEN 1 AND 16777216)
);

REVOKE ALL ON SCHEMA play402_fixed_views_v1 FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA play402_fixed_views_v1 FROM PUBLIC;
REVOKE ALL ON SCHEMA play402_fixed_views_v1 FROM play402_app;
REVOKE ALL ON ALL TABLES IN SCHEMA play402_fixed_views_v1 FROM play402_app;
GRANT USAGE ON SCHEMA play402_fixed_views_v1 TO play402_app;
GRANT SELECT, INSERT, UPDATE ON play402_fixed_views_v1.view_states TO play402_app;
GRANT SELECT ON play402_fixed_views_v1.migrations TO play402_app;
