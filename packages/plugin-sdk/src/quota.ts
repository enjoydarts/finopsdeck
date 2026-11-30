import { metricUnits, ProviderError, type ProviderObservation, type Unit } from './types.ts';
import { currency, decimal, instant } from './validation.ts';

const kinds = ['free_tier', 'included', 'hard_limit', 'rate_limit', 'budget'] as const;
const limitKinds = ['finite', 'unlimited', 'unknown'] as const;
const windowTypes = ['calendar', 'rolling', 'billing', 'instant', 'lifetime'] as const;
const cadences = ['day', 'week', 'month', 'year'] as const;
const coverages = ['complete', 'partial', 'unknown'] as const;

export interface QuotaWindow {
  connectionId: string;
  metricKey: string;
  scopeId: string;
  scope: ProviderObservation['coverage'];
  used: string | null;
  limit: string | null;
  limitKind: typeof limitKinds[number];
  unit: Unit;
  currency: string | null;
  kind: typeof kinds[number];
  windowType: typeof windowTypes[number];
  /** The provider's declared cadence when its precise boundaries are unavailable. */
  windowCadence?: typeof cadences[number] | null;
  windowStart: string | null;
  windowEnd: string | null;
  resetAt: string | null;
  timezone: string | null;
  observedAt: string;
  /** Stable adapter-defined provenance token. It must never include provider input or credentials. */
  sourceRef: string;
  quality: ProviderObservation['quality'];
  coverage: typeof coverages[number];
}

function quantity(value: string): string {
  // A normalized decimal expanded from source notation can exceed the raw parser's input length.
  const canonical = typeof value === 'string' && value.length <= 228 && /^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/.test(value)
    ? value : decimal(value);
  if (canonical.startsWith('-')) throw new ProviderError('invalid_response');
  return canonical;
}

export function normalizeQuotaWindow(window: QuotaWindow): QuotaWindow {
  const { connectionId, metricKey, scopeId, scope, kind, limitKind, unit, windowType, windowCadence,
    coverage, quality, sourceRef, timezone } = window;
  const identifier = /^[a-zA-Z0-9._:/-]{1,256}$/;
  const resourceId = /^(?:[a-zA-Z0-9._:/!~*'()-]|%[0-9A-Fa-f]{2}){1,4096}$/;
  if (![connectionId, metricKey].every((value) => typeof value === 'string' && identifier.test(value)) ||
    typeof scopeId !== 'string' || scopeId.length > 4096 || !(scope === 'resource' ? resourceId : identifier).test(scopeId) ||
    (scope !== 'account' && scope !== 'resource') || !kinds.includes(kind) || !limitKinds.includes(limitKind) ||
    !metricUnits.includes(unit) || !windowTypes.includes(windowType) || (windowCadence != null && !cadences.includes(windowCadence)) ||
    !coverages.includes(coverage) || !['actual', 'estimated', 'manual'].includes(quality) ||
    typeof sourceRef !== 'string' || !/^[a-z][a-z0-9._-]{0,127}$/.test(sourceRef) || (limitKind === 'finite') !== (window.limit !== null) ||
    (unit === 'money') !== (window.currency !== null)) throw new ProviderError('invalid_response');

  if (timezone !== null) {
    try {
      if (typeof timezone !== 'string' || !timezone || timezone.length > 128) throw new RangeError();
      new Intl.DateTimeFormat('en', { timeZone: timezone });
    } catch {
      throw new ProviderError('invalid_response');
    }
  }
  const observedAt = instant(window.observedAt);
  const windowStart = window.windowStart === null ? null : instant(window.windowStart);
  const windowEnd = window.windowEnd === null ? null : instant(window.windowEnd);
  const resetAt = window.resetAt === null ? null : instant(window.resetAt);
  if ((windowStart && windowStart > observedAt) || (windowStart && windowEnd && windowStart >= windowEnd) ||
    (windowStart && resetAt && windowStart >= resetAt)) throw new ProviderError('invalid_response');

  return {
    connectionId, metricKey, scopeId, scope, used: window.used === null ? null : quantity(window.used),
    limit: window.limit === null ? null : quantity(window.limit), limitKind, unit,
    currency: window.currency === null ? null : currency(window.currency), kind, windowType, windowCadence: windowCadence ?? null,
    windowStart, windowEnd, resetAt, timezone, observedAt, sourceRef, quality, coverage
  };
}

/** Arithmetic uses decimal strings. Display truncation preserves which side of an integer threshold a ratio lies on. */
export function quotaUtilizationPercent({ used, limit, limitKind }: Pick<QuotaWindow, 'used' | 'limit' | 'limitKind'>): string | null {
  if (used === null || limitKind !== 'finite' || limit === null) return null;
  const [usedWhole, usedFraction = ''] = quantity(used).split('.');
  const [limitWhole, limitFraction = ''] = quantity(limit).split('.');
  const numerator = BigInt(usedWhole + usedFraction) * 100n * 10n ** BigInt(limitFraction.length);
  const denominator = BigInt(limitWhole + limitFraction) * 10n ** BigInt(usedFraction.length);
  if (denominator === 0n) return null;

  let places = 6;
  let scale = 10n ** BigInt(places);
  let scaled = numerator * scale / denominator;
  while (scaled % scale === 0n && numerator * scale % denominator !== 0n) {
    places++;
    scale *= 10n;
    scaled = numerator * scale / denominator;
  }
  const fraction = (scaled % scale).toString().padStart(places, '0').replace(/0+$/, '');
  const whole = (scaled / scale).toString();
  return fraction ? whole + '.' + fraction : whole;
}
