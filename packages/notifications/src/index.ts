export const channelKinds = ['slack', 'discord'] as const;
export type ChannelKind = (typeof channelKinds)[number];

export function isChannelKind(value: unknown): value is ChannelKind {
  return value === 'slack' || value === 'discord';
}

// Match the complete canonical URL, including case and separators, before fetch can normalize it.
const incomingWebhooks = {
  slack: /^https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{1,32}\/[A-Z0-9]{2,33}\/[A-Za-z0-9_-]{16,256}$/,
  discord: /^https:\/\/discord\.com\/api\/webhooks\/[0-9]{17,20}\/[A-Za-z0-9._-]{16,256}$/
};

export function validWebhook(kind: ChannelKind, value: unknown): value is string {
  return typeof value === 'string' && value.length <= 512 && value.trim() === value &&
    incomingWebhooks[kind].test(value);
}

export type DeliveryResult = 'sent' | 'rejected' | 'failed' | 'retry';

async function postWebhook(kind: ChannelKind, endpoint: string, message: string, request: typeof fetch) {
  const payload = kind === 'slack'
    ? { text: message, unfurl_links: false, unfurl_media: false }
    : { content: message, allowed_mentions: { parse: [] }, flags: 4 };
  // Discord's wait=true requires server confirmation even when a message cannot be saved.
  const url = kind === 'discord' ? endpoint + '?wait=true' : endpoint;
  const response = await request(url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    // Workers support manual redirects on older compatibility dates. The caller rejects 3xx responses.
    redirect: 'manual', signal: AbortSignal.timeout(5_000)
  });
  await response.body?.cancel().catch(() => {});
  return response;
}

const rejectedStatus = new Set([401, 403, 404, 410]);

export async function deliverWebhook(
  kind: ChannelKind, endpoint: string, message: string, request: typeof fetch = fetch
): Promise<DeliveryResult> {
  if (!validWebhook(kind, endpoint)) return 'rejected';
  try {
    const response = await postWebhook(kind, endpoint, message, request);
    if (response.ok) return 'sent';
    if (rejectedStatus.has(response.status)) return 'rejected';
    return response.status === 408 || response.status === 429 || response.status >= 500 ? 'retry' : 'failed';
  } catch {
    return 'retry';
  }
}

type ScheduledDelivery = { state: 'sent' | 'rejected' | 'failed' | 'unconfirmed' }
  | { state: 'rate-limited'; retryAfterMs: number };

const maxScheduledRetryAfter = 6 * 60 * 60_000;

export async function deliverScheduledWebhook(kind: ChannelKind, endpoint: string, message: string,
  request: typeof fetch = fetch, clock = Date.now): Promise<ScheduledDelivery> {
  if (!validWebhook(kind, endpoint)) return { state: 'rejected' };
  try {
    const response = await postWebhook(kind, endpoint, message, request);
    if (response.ok) return { state: 'sent' };
    if (rejectedStatus.has(response.status)) return { state: 'rejected' };
    if (response.status === 429) {
      const delay = response.headers.get('retry-after') ?? '';
      const ms = /^\d+(?:\.\d+)?$/.test(delay) ? Math.ceil(Number(delay) * 1000) : Date.parse(delay) - clock();
      if (ms > maxScheduledRetryAfter) return { state: 'failed' };
      return { state: 'rate-limited', retryAfterMs: Number.isFinite(ms) ? Math.max(0, ms) : 0 };
    }
    // A timeout or server error may have happened after the message was accepted.
    return { state: response.status === 408 || response.status >= 500 ? 'unconfirmed' : 'failed' };
  } catch {
    return { state: 'unconfirmed' };
  }
}
