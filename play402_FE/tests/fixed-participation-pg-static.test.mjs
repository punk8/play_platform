import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

const migration = new URL('../src/server/fixed-participation-pg/migrations/0001_fixed_views.sql', import.meta.url);

test('PGS01 static migration creates only the approved isolated schema and two tables', async () => {
  const sql = await readFile(migration, 'utf8');
  assert.deepEqual([...sql.matchAll(/CREATE\s+SCHEMA\s+(\w+)/gi)].map(match => match[1]), ['play402_fixed_views_v1']);
  assert.deepEqual([...sql.matchAll(/CREATE\s+TABLE\s+([\w.]+)/gi)].map(match => match[1]).sort(),
    ['play402_fixed_views_v1.migrations', 'play402_fixed_views_v1.view_states']);
  assert.doesNotMatch(sql, /play402_local_v1|play402_read_access_v1|\b(?:DROP|TRUNCATE|DELETE|CREATE\s+(?:ROLE|DATABASE|EXTENSION)|ALTER\s+ROLE)\b/i);
  assert.match(sql, /CREATE\s+SCHEMA\s+play402_fixed_views_v1\s+AUTHORIZATION\s+play402_owner/i);
});

test('PGS02 SQL enforces physical realm count revision and exact TEXT byte format boundaries', async () => {
  const sql = await readFile(migration, 'utf8');
  assert.match(sql, /realm_slot\s+integer\s+PRIMARY\s+KEY\s+CHECK\s*\(realm_slot\s+BETWEEN\s+1\s+AND\s+128\)/i);
  assert.match(sql, /realm_id\s+text\s+NOT\s+NULL\s+UNIQUE/i);
  assert.match(sql, /revision\s+bigint\s+NOT\s+NULL\s+CHECK\s*\(revision\s+BETWEEN\s+1\s+AND\s+9007199254740991\)/i);
  assert.match(sql, /state_text\s+text\s+NOT\s+NULL\s+CHECK\s*\(octet_length\(state_text\)\s+BETWEEN\s+1\s+AND\s+16777216\)/i);
  assert.doesNotMatch(sql, /\bjsonb?\b/i);
  for (const field of ['digest', 'config_digest', 'state_digest']) {
    assert.match(sql, new RegExp(`${field}\\s+text\\s+NOT\\s+NULL\\s+CHECK\\s*\\(${field}\\s+~\\s+'\\^\\[a-f0-9\\]\\{64\\}\\$'\\)`, 'i'));
  }
});

test('PGS03 migration grants only necessary app access and removes PUBLIC privileges in the new namespace', async () => {
  const sql = await readFile(migration, 'utf8');
  const statements = sql.split(';').map(statement => statement.trim().replace(/\s+/g, ' ')).filter(Boolean);
  const grants = statements.filter(statement => /^GRANT /i.test(statement)).map(statement => statement.toUpperCase()).sort();
  assert.deepEqual(grants, [
    'GRANT SELECT ON PLAY402_FIXED_VIEWS_V1.MIGRATIONS TO PLAY402_APP',
    'GRANT SELECT, INSERT, UPDATE ON PLAY402_FIXED_VIEWS_V1.VIEW_STATES TO PLAY402_APP',
    'GRANT USAGE ON SCHEMA PLAY402_FIXED_VIEWS_V1 TO PLAY402_APP',
  ].sort());
  assert.match(sql, /REVOKE\s+ALL\s+ON\s+SCHEMA\s+play402_fixed_views_v1\s+FROM\s+PUBLIC/i);
  assert.match(sql, /REVOKE\s+ALL\s+ON\s+ALL\s+TABLES\s+IN\s+SCHEMA\s+play402_fixed_views_v1\s+FROM\s+PUBLIC/i);
  assert.doesNotMatch(sql, /WITH\s+GRANT\s+OPTION/i);
});
