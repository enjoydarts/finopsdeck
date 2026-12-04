import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test } from 'node:test';
import { getOpenAICostAnomalySettings, setOpenAICostAnomalyConnection } from '../src/lib/server/cost-anomaly-notification-settings.ts';

function fixture() {
  const sql = new DatabaseSync(':memory:');
  const migrations = new URL('../../../packages/db/migrations/', import.meta.url);
  for (const file of readdirSync(migrations).filter((file) => file.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  function prepare(query: string, args: SQLInputValue[] = []) {
    return {
      bind: (...values: SQLInputValue[]) => prepare(query, values),
      first: async () => sql.prepare(query).get(...args) ?? null,
      all: async () => ({ results: sql.prepare(query).all(...args) })
    };
  }
  const db = { prepare } as unknown as D1Database;
  sql.exec(`INSERT INTO connections (id,provider_id,label,status,created_at,due_at) VALUES
    ('first','openai','First','connected','2026-12-01',0),
    ('second','openai','Second','pending','2026-12-01',0),
    ('paused','openai','Paused','paused','2026-12-01',0),
    ('different','openrouter','Different','connected','2026-12-01',0)`);
  return { sql, db, [Symbol.dispose]: () => sql.close() };
}

test('monitoring defaults to off and accepts only existing, unpaused OpenAI connections', async () => {
  using f = fixture();
  const read = () => getOpenAICostAnomalySettings(f.db);
  const select = (id: string | null) => setOpenAICostAnomalyConnection(f.db, id);
  assert.deepEqual(await read(), {
    connectionId: null,
    choices: [
      { id: 'first', label: 'First', status: 'connected' },
      { id: 'second', label: 'Second', status: 'pending' }
    ]
  });
  for (const id of ['paused', 'different', 'missing']) assert.equal(await select(id), false);
  assert.equal(await select('second'), true);
  assert.equal((await read()).connectionId, 'second');
  f.sql.exec("UPDATE connections SET status='paused' WHERE id='second'");
  assert.deepEqual((await read()).choices.at(-1), { id: 'second', label: 'Second', status: 'paused' });
  assert.equal(await select('second'), false);
  assert.equal(await select(null), true);
  assert.equal((await read()).connectionId, null);
  assert.deepEqual((await read()).choices.map(({ id }) => id), ['first']);
  assert.equal(await select('first'), true);
  f.sql.exec("DELETE FROM connections WHERE id='first'");
  assert.deepEqual(await read(), { connectionId: null, choices: [] });
});

test('switching or turning off OpenAI clears only outgoing OpenAI work and preserves incident history', async () => {
  using f = fixture();
  const select = (id: string | null) => setOpenAICostAnomalyConnection(f.db, id);
  assert.equal(await select('first'), true);
  f.sql.exec(`INSERT INTO cost_anomaly_progress (connection_id,metric_id,currency,last_assessed_day,last_assessed_generation,
    pending_day,pending_generation,pending_token,pending_at,pending_source_record_key,pending_source_revision,
    pending_reported_cost,pending_billing_account_key) VALUES
    ('first','openai.daily_cost','USD','2026-12-01',0,'2026-12-02',0,'first','2026-12-04','key','revision','42','account'),
    ('first','another.metric','USD',NULL,NULL,'2026-12-02',0,'other','2026-12-04',NULL,NULL,NULL,NULL),
    ('second','openai.daily_cost','EUR',NULL,NULL,'2026-12-02',0,'second','2026-12-04',NULL,NULL,NULL,NULL);

    INSERT INTO cost_anomaly_incidents (id,connection_id,metric_id,currency,opened_day,opened_at,
      opening_assessment,recovery_threshold,last_anomaly_day)
    SELECT 'incident-' || pending_token,connection_id,metric_id,currency,'2026-12-01','2026-12-04',
      '{"kind":"spike","expected":"10","observed":"42"}','10','2026-12-01' FROM cost_anomaly_progress;
    INSERT INTO notification_channels (kind,revision,encrypted) VALUES ('slack','revision','cipher'),('discord','revision','cipher');
    INSERT INTO notification_outbox (channel,anomaly_incident_id,locale,time_zone,state,due_at,lease_token)
    SELECT 'slack',id,'en','UTC','pending',0,'lease' FROM cost_anomaly_incidents;
    INSERT INTO notification_outbox (channel,anomaly_incident_id,locale,time_zone,state,due_at)
    VALUES ('discord','incident-first','en','UTC','sent',0)`);
  const pending = () => f.sql.prepare(`SELECT pending_token FROM cost_anomaly_progress WHERE pending_token IS NOT NULL
    ORDER BY pending_token`).all().map((row) => row.pending_token);
  const deliveries = () => f.sql.prepare(`SELECT anomaly_incident_id || ':' || state AS delivery
    FROM notification_outbox ORDER BY delivery`).all().map((row) => row.delivery);
  assert.equal(await select('first'), true);
  assert.deepEqual(pending(), ['first', 'other', 'second']);
  assert.equal(await select('second'), true);
  assert.deepEqual(pending(), ['other', 'second']);
  assert.deepEqual(deliveries(), ['incident-first:sent', 'incident-other:pending', 'incident-second:pending']);
  const old = f.sql.prepare(`SELECT last_assessed_day,pending_day,pending_generation,pending_token,pending_at,
    pending_source_record_key,pending_source_revision,pending_reported_cost,pending_billing_account_key
    FROM cost_anomaly_progress WHERE connection_id='first' AND metric_id='openai.daily_cost'`).get();
  assert.deepEqual(Object.values(old!), ['2026-12-01', null, null, null, null, null, null, null, null]);
  assert.equal(await select(null), true);
  assert.deepEqual(pending(), ['other']);
  assert.deepEqual(deliveries(), ['incident-first:sent', 'incident-other:pending']);
  assert.equal(f.sql.prepare('SELECT count(*) AS total FROM cost_anomaly_incidents').get()?.total, 3);
});
