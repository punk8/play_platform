# Isolated local PostgreSQL fixed views

This work-card-5 subset implements the existing internal fixed-view transaction port with a new local PostgreSQL namespace. It does not change the memory lifecycle, capture codec, older read service, financial state, routes, caches, tasks, or deployment. The caller supplies and closes a pool created through the existing local configuration factory.

`new PgFixedViewStore(pool, config)` only validates and captures configuration. It does not connect, migrate, create a realm, or close the pool. Every transaction verifies the complete configuration before connecting and then verifies the actual `play402_local` database and `play402_app` role. A wrong database or role fails closed.

## Storage and identity

The only runtime table is `play402_fixed_views_v1.view_states`. `realm_id` is the stable unique identity; changing its configuration digest cannot create a replacement realm. A realm transaction lock also protects missing rows. New realms additionally obtain a separate global allocation lock and select the smallest unused physical slot from 1 through 128. A primary key plus SQL range check makes 128 rows a physical schema limit, not a subscription, product default, or throughput claim. Capacity failure never deletes or evicts a realm.

Rows retain the complete configuration digest, a positive database revision, the exact canonical `state_text`, and its SHA-256 digest. The database revision is independent of the grant/generation sequence. Revoking the final grant preserves the row, binding, sequence, and revision history. A missing realm cannot be allocated by a read, failed authorization, or ordinary service operation. Only trusted `issue-test-grant` work that actually creates grant state may allocate it.

The stored representation is TEXT rather than JSONB. JavaScript JSON escapes, including accepted lone surrogates and escaped null characters in bounded pending input, remain intact. Database-side `octet_length` gating occurs before returning the text; the adapter checks string type, local byte bounds, digest, complete state validation, and exact canonical serialization before work. Ready captures are fully checked against independently stored expected inputs. Checksums detect accidental corruption; they do not prove authenticity, source completeness, currentness, authorization, or protection against a database administrator rewriting consistent data.

## Atomic work and failure

The adapter implements `FixedViewStore.transact(binding, operation, work)` unchanged. Work receives detached mutable staged state and must be synchronous. Native promise rejections are consumed while asynchronous results and thenables are rejected. The result is detached and frozen, and the whole candidate state is validated, byte-counted, and serialized before any subsequent database wait. Retaining callback references cannot change the written string or returned result later. Trusted executable callbacks are not an arbitrary-code sandbox.

Unchanged state performs no insert or revision update. Changed rows use a conditional update including the original realm, configuration digest, and revision; exactly one matching row is required. Revision exhaustion fails without wrapping, resetting, or eviction.

Before-COMMIT failures roll back. A failed rollback discards the connection. After COMMIT is attempted, a failed acknowledgement discards the connection without claiming rollback or retrying. A changed transaction reports the shared fixed-view `outcome-unknown` error; a read-only commit failure reports `storage-failure`. The existing service can therefore return its local attempted handle after an uncertain reserve or refresh and observe that exact generation.

`issueTestGrant(accountId)` remains a trusted assembly method, never public login. It creates a random credential and stores only its configuration-bound digest. An unconfirmed grant commit returns no credential and never automatically creates another grant. The committed grant may occupy capacity while inaccessible to the caller; lost-credential cleanup is outside this batch.

## Migration boundary

`migrateFixedViewDatabase(ownerPool)` accepts only actual `play402_local` / `play402_owner`. It verifies the checked-in SQL against its pinned digest, takes a separate migration lock, and either applies that static new-schema SQL or verifies an existing version without repair. It returns `{ version: 1, applied }` after commit. Migration commit acknowledgement loss is explicitly unknown and the connection is discarded.

Verification covers the unique migration version/digest, schema and table owners, permanent ordinary nonpartitioned tables without inheritance edges (including external parents or children), columns/types/nullability/defaults/type-default collations, required primary/unique/check constraints, supporting index definitions and readiness, absence of user triggers/rules/column ACLs, direct ACLs, individual effective privileges, and grant options. Existing catalog metadata is checked before selecting the migration marker. Definition comparison preserves column and expression casts while normalizing known literal formatting. PostgreSQL 17 and later also check the MAINTAIN privilege individually. A difference rejects; the adapter does not drop, recreate, or silently revoke existing rights to repair it. These listed checks are not protection against an administrator with unrestricted catalog and data modification rights.

PUBLIC has no rights in the new namespace. The application role gets only schema USAGE, SELECT/INSERT/UPDATE on `view_states`, and SELECT on `migrations`, without grant options. It receives no new DELETE, TRUNCATE, CREATE, DDL, role, or old-object permissions. The owner role and all existing schemas, tables, rows, and ACLs remain outside migration targets.

The separately invoked `scripts/local-fixed-views-migrate.ts` accepts only `--apply-local-only`. Importing it is inert; no default start or test command runs the migration. Actual local migration and database tests must follow the recorded authorization and pre/post protection checks. Fake pools are not real networking faults, pool/process replacement is not an independent backup, and this module is not verified Supabase or cloud deployment.

No TTL, scheduled cleanup, realm deletion, cache, task table, provider fetching, wallet signing, transaction broadcast, preview restart, or deployment is introduced.
