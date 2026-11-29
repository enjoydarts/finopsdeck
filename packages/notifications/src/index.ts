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

export async function deliverWebhook(
  kind: ChannelKind, endpoint: string, message: string, request: typeof fetch = fetch
): Promise<DeliveryResult> {
  if (!validWebhook(kind, endpoint)) return 'rejected';
  const payload = kind === 'slack'
    ? { text: message, unfurl_links: false, unfurl_media: false }
    : { content: message, allowed_mentions: { parse: [] }, flags: 4 };
  try {
    // Discord's wait=true requires server confirmation even when a message cannot be saved.
    const url = kind === 'discord' ? endpoint + '?wait=true' : endpoint;
    const response = await request(url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
      redirect: 'error', signal: AbortSignal.timeout(5_000)
    });
    await response.body?.cancel().catch(() => {});
    if (response.ok) return 'sent';
    if ([401, 403, 404, 410].includes(response.status)) return 'rejected';
    return response.status === 408 || response.status === 429 || response.status >= 500 ? 'retry' : 'failed';
  } catch {
    return 'retry';
  }
}
