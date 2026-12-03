import { decimal,object,parseLosslessJson,ProviderError } from '../../../../../packages/plugin-sdk/src/index.ts';
import { multiplyDecimal,subtractDecimal } from '../../../../../packages/pricing/src/decimal.ts';
import { readBoundedBody } from './request-body.ts';

export const openRouterModelPriceDocs = 'https://openrouter.ai/docs/api/api-reference/models/get-model';
const modelSlug = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const maximumModels = 40;
const refreshMilliseconds = 60_000;
const responseBytes = 128 * 1024;

type CatalogQuote = {model:string;version:string;prompt:string;completion:string};
type StoredQuote = [version:string,prompt:string,completion:string];
type PriceRow = {model:string;quote:string;observedAt:string;priorQuote:string|null;priorObservedAt:string|null};

export function isOpenRouterPriceModel(input:string) {
  return modelSlug.test(input);
}

function retryAt(value:string|null) {
  if (!value) return undefined;
  const at=/^\d{1,7}$/.test(value) ? Date.now()+Number(value)*1000 : Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}

function rate(value:unknown):string {
  if (typeof value!=='string') throw new ProviderError('invalid_response');
  const normalized = decimal(value);
  // After conversion to one million tokens, Intl can display up to 100 fractional digits.
  if (normalized.startsWith('-') || (normalized.split('.')[1]?.length ?? 0) > 106) {
    throw new ProviderError('invalid_response');
  }
  return normalized;
}

export async function readOpenRouterCatalogQuote(model:string,fetcher:typeof fetch=fetch):Promise<CatalogQuote> {
  if (!isOpenRouterPriceModel(model)) throw new ProviderError('invalid_response');
  const path=model.split('/').map(encodeURIComponent).join('/');
  const response=await fetcher(new URL('/api/v1/model/'+path,'https://openrouter.ai'),{
    method:'GET',redirect:'manual',headers:{accept:'application/json'},signal:AbortSignal.timeout(8_000)
  });
  if (response.status===429) throw new ProviderError('rate_limited',retryAt(response.headers.get('retry-after')),429);
  const media=response.headers.get('content-type')?.split(';')[0]?.trim();
  if (response.status!==200 || media!=='application/json' || response.headers.has('content-range')) {
    throw new ProviderError('invalid_response');
  }
  const bytes=await readBoundedBody(response,responseBytes);
  if (!bytes) throw new ProviderError('response_too_large');
  const data=object(object(parseLosslessJson(new TextDecoder('utf-8',{fatal:true}).decode(bytes),{rejectDuplicateKeys:true})).data);
  if (data.id!==model || typeof data.canonical_slug!=='string' || !isOpenRouterPriceModel(data.canonical_slug)) {
    throw new ProviderError('invalid_response');
  }
  const pricing=object(data.pricing);
  return {model,version:data.canonical_slug,prompt:rate(pricing.prompt),completion:rate(pricing.completion)};
}

export async function loadOpenRouterCatalogPrices(db:D1Database) {
  const {results}=await db.prepare(`SELECT model,quote,observed_at AS observedAt,prior_quote AS priorQuote,
    prior_observed_at AS priorObservedAt FROM openrouter_catalog_prices ORDER BY model LIMIT ?`).bind(maximumModels).all<PriceRow>();
  const display=(json:string,observedAt:string) => {
    const [version,prompt,completion]=JSON.parse(json) as StoredQuote;
    return {version,observedAt,prompt:multiplyDecimal(prompt,'1000000'),completion:multiplyDecimal(completion,'1000000')};
  };
  return results.map(row=>{
    const current=display(row.quote,row.observedAt);
    const prior=row.priorQuote && row.priorObservedAt ? display(row.priorQuote,row.priorObservedAt) : null;
    return {model:row.model,current,prior,change:prior ? {
      prompt:subtractDecimal(current.prompt,prior.prompt),completion:subtractDecimal(current.completion,prior.completion)
    } : null};
  });
}

export async function refreshOpenRouterCatalogPrice(db:D1Database,model:string,
  fetcher:typeof fetch=fetch,clock:()=>Date=()=>new Date()) {
  if (!isOpenRouterPriceModel(model)) return 'invalid' as const;
  const now=clock().getTime();
  const lease=crypto.randomUUID();
  const claimed=await db.prepare(`UPDATE openrouter_catalog_refresh SET next_at=?1,lease=?2
    WHERE id=1 AND next_at<=?3 AND (EXISTS (SELECT 1 FROM openrouter_catalog_prices WHERE model=?4)
      OR (SELECT COUNT(*) FROM openrouter_catalog_prices)<?5)
    RETURNING id`).bind(now+refreshMilliseconds,lease,now,model,maximumModels).first();
  if (!claimed) return 'limited' as const;
  let quote:CatalogQuote;
  try {
    quote=await readOpenRouterCatalogQuote(model,fetcher);
  } catch (cause) {
    if (cause instanceof ProviderError && cause.retryAt) {
      await db.prepare('UPDATE openrouter_catalog_refresh SET next_at=MAX(next_at,?) WHERE id=1 AND lease=?')
        .bind(cause.retryAt,lease).run();
    }
    return 'unavailable' as const;
  }
  const {meta}=await db.prepare(`INSERT INTO openrouter_catalog_prices(model,quote,observed_at)
    SELECT ?,?,? FROM openrouter_catalog_refresh WHERE id=1 AND lease=?
    ON CONFLICT(model) DO UPDATE SET
      prior_quote=CASE WHEN excluded.quote=openrouter_catalog_prices.quote THEN openrouter_catalog_prices.prior_quote
        WHEN json_extract(excluded.quote,'$[0]')=json_extract(openrouter_catalog_prices.quote,'$[0]') THEN openrouter_catalog_prices.quote END,
      prior_observed_at=CASE WHEN excluded.quote=openrouter_catalog_prices.quote THEN openrouter_catalog_prices.prior_observed_at
        WHEN json_extract(excluded.quote,'$[0]')=json_extract(openrouter_catalog_prices.quote,'$[0]') THEN openrouter_catalog_prices.observed_at END,
      quote=excluded.quote,
      observed_at=excluded.observed_at
    WHERE excluded.observed_at>openrouter_catalog_prices.observed_at
  `).bind(model,JSON.stringify([quote.version,quote.prompt,quote.completion]),clock().toISOString(),lease).run();
  return meta.changes ? 'saved' as const : 'limited' as const;
}
