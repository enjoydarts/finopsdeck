import { decimal, instant, object, parseLosslessJson, ProviderError } from '../../../../../packages/plugin-sdk/src/index.ts';
import { subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { readBoundedBody } from './request-body.ts';

const offer = 'AmazonS3';
const region = 'us-east-1';
export const awsS3CatalogUrl = `https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/${offer}/current/${region}/index.json`;

const responseBytes = 1024 * 1024;
const token = /^[A-Z0-9]{10}$/;
const skuCode = /^[A-Z0-9]{16}$/;
const etagPattern = /^(?:W\/)?"[!#-~]{1,128}"$/;
const measures = {
  storage: {
    family: 'Storage', unit: 'GB-Mo',
    attributes: { usagetype: 'TimedStorage-ByteHrs', storageClass: 'General Purpose', volumeType: 'Standard' }
  },
  tier2_requests: {
    family: 'API Request', unit: 'Requests',
    attributes: { usagetype: 'Requests-Tier2', group: 'S3-API-Tier2' }
  }
} as const;

type Measure = keyof typeof measures;
type PriceBand = {
  measure: Measure;
  sku: string;
  rateCode: string;
  unit: typeof measures[Measure]['unit'];
  currency: 'USD';
  begin: string;
  end: string | null;
  price: string;
  effectiveAt: string;
};

export type AwsS3CatalogQuote = {
  region: typeof region;
  version: string;
  publishedAt: string;
  bands: PriceBand[];
};

function check(valid: unknown): asserts valid {
  if (!valid) throw new ProviderError('invalid_response');
}

function nonnegative(value: unknown) {
  check(typeof value === 'string' && /^\d{1,30}(?:\.\d{1,30})?$/.test(value));
  return decimal(value);
}

function orderedByBegin(left: PriceBand, right: PriceBand) {
  const difference = subtractDecimal(left.begin, right.begin);
  return difference.startsWith('-') ? -1 : Number(difference !== '0');
}

function bandsForMeasure(products: Record<string, unknown>, onDemand: Record<string, unknown>, measure: Measure) {
  const definition = measures[measure];
  const matchingProducts = Object.entries(products).filter(([, entry]) => {
    const product = object(entry);
    if (product.productFamily !== definition.family) return false;
    const attributes = object(product.attributes);
    return attributes.regionCode === region && attributes.servicecode === offer && attributes.locationType === 'AWS Region'
      && Object.entries(definition.attributes).every(([key, value]) => attributes[key] === value);
  });
  check(matchingProducts.length === 1);
  const [sku, product] = matchingProducts[0]!;
  check(skuCode.test(sku) && object(product).sku === sku);

  const terms = Object.entries(object(onDemand[sku]));
  check(terms.length === 1);
  const [termId, termValue] = terms[0]!;
  const term = object(termValue);
  check(term.sku === sku && typeof term.offerTermCode === 'string' && token.test(term.offerTermCode) &&
    termId === `${sku}.${term.offerTermCode}` && Object.keys(object(term.termAttributes)).length === 0);
  const effectiveAt = instant(term.effectiveDate);
  const dimensions = Object.entries(object(term.priceDimensions));
  check(dimensions.length > 0 && dimensions.length <= 32);

  const bands = dimensions.map(([rateCode, dimension]): PriceBand => {
    const rate = object(dimension);
    check(rate.rateCode === rateCode && rateCode.startsWith(`${termId}.`) && token.test(rateCode.slice(termId.length + 1)) &&
      rate.unit === definition.unit && Array.isArray(rate.appliesTo) && rate.appliesTo.length === 0);
    const begin = nonnegative(rate.beginRange);
    const end = rate.endRange === 'Inf' ? null : nonnegative(rate.endRange);
    check(end === null || (!subtractDecimal(end, begin).startsWith('-') && end !== begin));
    return { measure, sku, rateCode, unit: definition.unit, currency: 'USD', begin, end,
      price: nonnegative(object(rate.pricePerUnit).USD), effectiveAt };
  }).sort(orderedByBegin);

  let expectedBegin: string | null = '0';
  for (const band of bands) {
    check(band.begin === expectedBegin);
    expectedBegin = band.end;
  }
  check(expectedBegin === null);
  return bands;
}

export function parseAwsS3CatalogQuote(bytes: Uint8Array): AwsS3CatalogQuote {
  if (bytes.byteLength > responseBytes) throw new ProviderError('response_too_large');
  let catalog: Record<string, unknown>;
  try {
    catalog = object(parseLosslessJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes), { rejectDuplicateKeys: true }));
  } catch {
    throw new ProviderError('invalid_response');
  }
  check(catalog.formatVersion === 'v1.0' && catalog.offerCode === offer &&
    typeof catalog.version === 'string' && /^\d{14}$/.test(catalog.version));
  const products = object(catalog.products);
  const onDemand = object(object(catalog.terms).OnDemand);
  return {
    region, version: catalog.version, publishedAt: instant(catalog.publicationDate),
    bands: [...bandsForMeasure(products, onDemand, 'storage'), ...bandsForMeasure(products, onDemand, 'tier2_requests')]
  };
}

function retryAt(raw: string | null) {
  if (raw === null) return undefined;
  const time = /^\d{1,7}$/.test(raw) ? Date.now() + Number(raw) * 1000 : Date.parse(raw);
  return Number.isFinite(time) ? time : undefined;
}

export async function readAwsS3CatalogQuote(previousEtag: string | null, fetcher: typeof fetch = fetch) {
  const conditionalEtag = previousEtag && etagPattern.test(previousEtag) ? previousEtag : null;
  const headers = new Headers({ accept: 'application/json' });
  if (conditionalEtag) headers.set('if-none-match', conditionalEtag);
  const response = await fetcher(awsS3CatalogUrl, {
    method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(8_000)
  });
  const etag = response.headers.get('etag');
  if (response.status === 304 && conditionalEtag) {
    check(etag === null || (etagPattern.test(etag) && etag.replace(/^W\//, '') === conditionalEtag.replace(/^W\//, '')));
    return { state: 'unchanged' as const, etag: conditionalEtag };
  }
  if (response.status === 429) throw new ProviderError('rate_limited', retryAt(response.headers.get('retry-after')), 429);
  if (response.status >= 500) throw new ProviderError('upstream_error', undefined, response.status);
  const mediaType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  // The AWS regional JSON endpoint currently serves the file as an octet stream.
  check(response.status === 200 && (mediaType === 'application/json' || mediaType === 'application/octet-stream')
    && !response.headers.has('content-range'));
  const bytes = await readBoundedBody(response, responseBytes);
  if (!bytes) throw new ProviderError('response_too_large');
  return { state: 'quoted' as const, etag: etag && etagPattern.test(etag) ? etag : null, quote: parseAwsS3CatalogQuote(bytes) };
}
