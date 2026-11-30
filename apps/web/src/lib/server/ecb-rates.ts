import { readBoundedBody } from './request-body.ts';

const feedUrl = 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml';
const maxBytes = 128 * 1024;
const retryDelay = 2 * 60_000;
const refreshDelay = 15 * 60_000;

export interface FxRefreshOptions {
  now?: Date;
  request?: typeof fetch;
}

/** Decode the ECB Eurofxref Cube feed. No XML entities or arbitrary markup are interpreted. */
export function parseEcbRates(xml: string, today: string): Record<string, Record<string, string>> {
  const envelope = /<gesmes:name>European Central Bank<\/gesmes:name>\s*<\/gesmes:Sender>\s*<Cube>\s*([\s\S]+?)\s*<\/Cube>\s*<\/gesmes:Envelope>\s*$/;
  const body = envelope.exec(xml)?.[1];
  if (!body || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('invalid_ecb_feed');

  const days: Record<string, Record<string, string>> = {};
  const dayPattern = /<Cube\s+time=(["'])(\d{4}-\d{2}-\d{2})\1\s*>([\s\S]+?)<\/Cube>\s*/y;
  let count = 0;
  for (let offset = 0; offset < body.length;) {
    dayPattern.lastIndex = offset;
    const day = dayPattern.exec(body);
    if (!day || ++count > 100) throw new Error('invalid_ecb_feed');
    offset = dayPattern.lastIndex;
    const date = day[2]!;
    const timestamp = Date.parse(date);
    if (date > today || Object.hasOwn(days, date) || !Number.isFinite(timestamp)
      || new Date(timestamp).toISOString().slice(0, 10) !== date) throw new Error('invalid_ecb_feed');
    const rates: Record<string, string> = { EUR: '1' };
    const cells = day[3]!.trim();
    const ratePattern = /<Cube\s+currency=(["'])([A-Z]{3})\1\s+rate=(["'])(\d{1,9}(?:\.\d{1,10})?)\3\s*\/>\s*/y;
    for (let cell = 0; cell < cells.length;) {
      ratePattern.lastIndex = cell;
      const row = ratePattern.exec(cells);
      if (!row) throw new Error('invalid_ecb_feed');
      cell = ratePattern.lastIndex;
      const currency = row[2]!;
      const rate = row[4]!;
      if (Object.hasOwn(rates, currency) || Number(rate) <= 0) throw new Error('invalid_ecb_feed');
      rates[currency] = rate;
    }
    if (!rates.USD) throw new Error('invalid_ecb_feed');
    days[date] = rates;
  }
  return days;
}

export async function refreshEcbRates(db: D1Database, { now = new Date(), request = fetch }: FxRefreshOptions = {}) {
  const time = now.getTime();
  const retryAt = time + retryDelay;
  const claim = await db.prepare(`INSERT INTO fx_ecb_refresh (id, next_at) VALUES (1, ?)
    ON CONFLICT (id) DO UPDATE SET next_at = excluded.next_at WHERE fx_ecb_refresh.next_at <= ?
    RETURNING id`).bind(retryAt, time).first();
  if (!claim) return;

  let days: ReturnType<typeof parseEcbRates>;
  try {
    const response = await request(feedUrl, {
      headers: { accept: 'application/xml, text/xml' },
      credentials: 'omit',
      redirect: 'manual',
      signal: AbortSignal.timeout(2500)
    });
    if (!response.ok || !/^(?:application|text)\/xml(?:;|$)/i.test(response.headers.get('content-type') ?? '')) return;
    const bytes = await readBoundedBody(response, maxBytes);
    if (!bytes?.length) return;
    days = parseEcbRates(new TextDecoder('utf-8', { fatal: true }).decode(bytes), now.toISOString().slice(0, 10));
  } catch {
    return; // A network or format failure leaves the cached rates intact.
  }

  await db.prepare(`INSERT INTO fx_ecb_days (rate_date, rates)
    SELECT key, value FROM json_each(?) WHERE true
    ON CONFLICT (rate_date) DO UPDATE SET rates = excluded.rates WHERE fx_ecb_days.rates <> excluded.rates`)
    .bind(JSON.stringify(days)).run();
  await db.prepare('UPDATE fx_ecb_refresh SET next_at = ? WHERE id = 1 AND next_at = ?')
    .bind(time + refreshDelay, retryAt).run();
}
