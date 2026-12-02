import { nextContractRenewal, type ContractSchedule } from '../../../../../packages/pricing/src/contract-schedule.ts';
import { listActiveContracts, paidContractLinkExists } from './contracts.ts';

const day = 86_400_000;
const scanLease = 600_000;

export async function getContractReminderSettings(db: D1Database): Promise<{ enabled: boolean }> {
  const row = await db.prepare('SELECT enabled FROM contract_reminder_settings WHERE id = 1').first<{ enabled: number }>();
  return { enabled: row?.enabled === 1 };
}

export async function saveContractReminderSettings(db: D1Database, enabled: boolean): Promise<void> {
  await db.prepare('UPDATE contract_reminder_settings SET enabled = ?1, next_scan_at = 0, scan_lease_until = 0 WHERE id = 1 AND enabled <> ?1')
    .bind(Number(enabled)).run();
}

// Reserve the scan in Cron's existing housekeeping batch. A stopped worker can retry after the lease expires.
export function claimContractReminderScan(db: D1Database, now: number) {
  const midnight = (Math.floor(now / day) + 1) * day;
  return db.prepare(`UPDATE contract_reminder_settings SET scan_lease_until = ?1, next_scan_at = ?3
    WHERE id = 1 AND enabled = 1 AND scan_lease_until <= ?2 AND (next_scan_at <= ?2 OR scan_lease_until <> 0)
      AND EXISTS (SELECT 1 FROM notification_channels WHERE enabled = 1)
      AND EXISTS (SELECT 1 FROM admin WHERE id = 1)
    RETURNING id`).bind(now + scanLease, now, midnight);
}

export async function queueContractReminders(db: D1Database, now: number): Promise<void> {
  const today = new Date(now).toISOString().slice(0, 10);
  const through = new Date(now + 7 * day).toISOString().slice(0, 10);
  const candidates = [];
  for (const contract of await listActiveContracts(db)) {
    const renewal = nextContractRenewal(contract, today);
    if (renewal && renewal <= through) {
      const { id, cadence, startsOn, endsOn, firstRenewalOn } = contract;
      candidates.push({ id, cadence, startsOn, endsOn, firstRenewalOn, renewal });
    }
  }

  const lease = now + scanLease;
  await db.batch([
    db.prepare(`INSERT INTO contract_renewal_reminders(contract_id, renewal_on, queued_at)
      SELECT c.id, r.value ->> '$.renewal', ?2 FROM json_each(?1) r JOIN fixed_contracts c ON c.id = r.value ->> '$.id'
      WHERE c.archived_at IS NULL AND c.cadence = r.value ->> '$.cadence'
        AND c.starts_on = r.value ->> '$.startsOn' AND c.ends_on IS r.value ->> '$.endsOn'
        AND c.first_renewal_on = r.value ->> '$.firstRenewalOn'
        AND EXISTS (SELECT 1 FROM contract_reminder_settings WHERE id = 1 AND enabled = 1 AND scan_lease_until = ?3)
        AND EXISTS (SELECT 1 FROM notification_channels WHERE enabled = 1)
        AND NOT ${paidContractLinkExists('c.id', "r.value ->> '$.renewal'")}
      ON CONFLICT(contract_id, renewal_on) DO NOTHING`).bind(JSON.stringify(candidates), now, lease),
    db.prepare(`UPDATE contract_reminder_settings SET scan_lease_until = 0 WHERE id = 1 AND enabled = 1 AND scan_lease_until = ?`)
      .bind(lease)
  ]);
}

export async function loadDeliverableContractReminder(db: D1Database, outboxId: number, token: string, revision: string, now: number) {
  const reminder = await db.prepare(`SELECT c.id, c.name, c.amount, c.currency, r.renewal_on AS renewalOn,
      c.cadence, c.starts_on AS startsOn, c.ends_on AS endsOn, c.first_renewal_on AS firstRenewalOn
    FROM notification_outbox o JOIN contract_renewal_reminders r ON r.id = o.contract_reminder_id
    JOIN fixed_contracts c ON c.id = r.contract_id JOIN notification_channels n ON n.kind = o.channel
    WHERE o.id = ?1 AND o.lease_token = ?2 AND n.revision = ?3 AND n.enabled = 1 AND c.archived_at IS NULL
      AND r.renewal_on >= ?4 AND EXISTS (SELECT 1 FROM contract_reminder_settings WHERE id = 1 AND enabled = 1)
      AND NOT ${paidContractLinkExists('c.id', 'r.renewal_on')}`)
    .bind(outboxId, token, revision, new Date(now).toISOString().slice(0, 10))
    .first<ContractSchedule & { id: string; name: string; amount: string; currency: string; renewalOn: string }>();
  return reminder && nextContractRenewal(reminder, reminder.renewalOn) === reminder.renewalOn ? reminder : null;
}
