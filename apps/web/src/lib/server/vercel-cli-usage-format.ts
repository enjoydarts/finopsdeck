import { decimal, instant, JsonNumber, parseLosslessJson } from '../../../../../packages/plugin-sdk/src/validation.ts';

export const vercelUsageLimits = {bytes:131072, rows:600, text:256} as const;

interface Service {
  name:string;
  product:string;
  quantity:string;
  unit:string | null;
  cost:string;
  included:boolean;
  category:'usage' | 'subscription';
}
interface Detail {
  name:string;
  totalCost:string;
  services:Service[];
}

type Period = 'daily' | 'weekly' | 'monthly';
type CostUnit = 'USD' | 'managed_infrastructure_units';

export interface VercelUsageReport {
  from:string;
  to:string;
  context:string;
  costUnit:CostUnit;
  totalCost:string;
  services:Service[];
  creditBalance:{
    cadence:'one_time' | 'annual' | 'monthly' | 'quarterly' | 'semi_annual' | null;
    currency:string;
    allocated:string;
    used:string;
    remaining:string;
  } | null;
  breakdown:{period:Period; data:Detail[]} | null;
  groupBy:{dimension:'project' | 'region'; data:Detail[]} | null;
}

export interface VercelUsageIssue {
  code:'json' | 'schema' | 'period' | 'limit' | 'detail';
  path?:string;
}

type Result = {state:'ready';dataset:VercelUsageReport} | {state:'invalid';issue:VercelUsageIssue};

class FormatError extends Error {
  readonly issue:VercelUsageIssue;
  constructor(code:VercelUsageIssue['code'], path?:string) {
    super(code);
    this.issue = path ? {code,path} : {code};
  }
}
function reject(code:VercelUsageIssue['code'], path?:string):never {
  throw new FormatError(code,path);
}

function record(value:unknown, fields:readonly string[], path?:string):Record<string,unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof JsonNumber ||
    Object.keys(value).some(key => !fields.includes(key))) reject('schema',path);
  return value as Record<string,unknown>;
}

function label(value:unknown, path:string):string {
  if (typeof value !== 'string') reject('schema',path);
  if (value.length > vercelUsageLimits.text) reject('limit',path);
  if (!value.trim() || /[\p{Cc}\p{Cs}\u2028-\u202e\u2066-\u2069]/u.test(value)) reject('schema',path);
  return value;
}

function choice<const T extends string>(value:unknown, choices:readonly T[], path:string):T {
  if (!choices.some(item => value === item)) reject('schema',path);
  return value as T;
}

function amount(value:unknown, path:string):string {
  if (!(value instanceof JsonNumber)) reject('schema',path);
  // The JSON parser already validated the numeric grammar. decimal bounds token length and exponent.
  try { return decimal(value); }
  catch { return reject('limit',path); }
}

function total(value:unknown, path:string):string {
  return amount(record(value,['cost'],path).cost,path + '.cost');
}

function timestamp(value:unknown, path:string):string {
  if (typeof value !== 'string' || value.length > 35) reject('period',path);
  const parts = /^(\d{4}-\d\d-\d\dT\d\d:\d\d)(:\d\d)?(?:\.(\d{1,9}))?(Z|[+-]\d\d:?\d\d)(?![\s\S])/.exec(value);
  if (!parts || (parts[3] && !parts[2])) reject('period',path);
  const zone = parts[4]!.replace(/^([+-]\d\d)(\d\d)$/,'$1:$2');
  const fraction = parts[3] ?? '';
  const seconds = parts[1]! + (parts[2] ?? ':00');
  try {
    const utc = instant(seconds + '.' + fraction.padEnd(3,'0') + zone);
    if (utc.length !== 24) reject('period',path);
    return utc.slice(0,-1) + fraction.slice(3).replace(/0+$/,'') + 'Z';
  } catch { return reject('period',path); }
}

function periodKey(value:unknown, period:Period, path:string):string {
  if (typeof value !== 'string') reject('detail',path);
  if (value === 'Unknown') return value; // CLI fallback for a missing sample time.
  switch (period) {
    case 'monthly':
      if (/^\d{4}-(?:0[1-9]|1[0-2])(?![\s\S])/.test(value)) return value;
      break;
    case 'weekly':
      if (/^\d{4}-W(?:0[1-9]|[1-4]\d|5[0-3])(?![\s\S])/.test(value)) return value;
      break;
    case 'daily':
      if (/^\d{4}-\d\d-\d\d(?![\s\S])/.test(value)) {
        const time = Date.parse(value + 'T00:00:00Z');
        if (Number.isFinite(time) && new Date(time).toISOString().slice(0,10) === value) return value;
      }
  }
  return reject('detail',path);
}

function balance(value:unknown, costUnit:CostUnit):VercelUsageReport['creditBalance'] {
  if (value === undefined) return null;
  const row = record(value,['currency','cadence','allocated','used','remaining'],'creditBalance');
  return {
    cadence:row.cadence === undefined ? null : choice(row.cadence,['one_time','annual','monthly','quarterly','semi_annual'],'creditBalance.cadence'),
    currency:choice(row.currency,[costUnit],'creditBalance.currency'),
    allocated:amount(row.allocated,'creditBalance.allocated'),
    used:amount(row.used,'creditBalance.used'),
    remaining:amount(row.remaining,'creditBalance.remaining')
  };
}

function compare(left:string, right:string):number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function readReport(value:unknown):VercelUsageReport {
  const root = record(value,['period','context','costUnit','services','totals','creditBalance','breakdown','groupBy']);
  const period = record(root.period,['from','to'],'period');
  const from = timestamp(period.from,'period.from');
  const to = timestamp(period.to,'period.to');
  // Removing the zone suffix allows a shorter fraction to sort before its more precise continuation.
  if (from.slice(0,-1) >= to.slice(0,-1)) reject('period','period.to');
  const costUnit = choice(root.costUnit,['USD','managed_infrastructure_units'],'costUnit');
  if (root.groupBy !== undefined && root.breakdown !== undefined) reject('detail','groupBy');

  let rowsLeft:number = vercelUsageLimits.rows;
  function rows(value:unknown, path:string):unknown[] {
    if (!Array.isArray(value)) reject('schema',path);
    if (value.length > rowsLeft) reject('limit',path);
    rowsLeft -= value.length;
    return value;
  }

  function services(value:unknown, path:string):Service[] {
    const seen = new Set<string>();
    return rows(value,path).map((entry,index) => {
      const location = path + '[' + index + ']';
      const row = record(entry,['name','product','quantity','unit','cost','included','category'],location);
      const product = label(row.product,location + '.product');
      if (typeof row.included !== 'boolean') reject('schema',location + '.included');
      // The CLI aggregates each product independently for included and metered usage.
      const key = JSON.stringify([product,row.included]);
      if (seen.has(key)) reject('schema',location + '.product');
      seen.add(key);
      return {
        name:label(row.name,location + '.name'), product,
        quantity:amount(row.quantity,location + '.quantity'),
        unit:row.unit === undefined ? null : label(row.unit,location + '.unit'),
        cost:amount(row.cost,location + '.cost'), included:row.included,
        category:choice(row.category,['usage','subscription'],location + '.category')
      };
    }).sort((a,b) => compare(a.product,b.product) || Number(a.included) - Number(b.included));
  }

  function detail(value:unknown, path:string, period?:Period):Detail[] {
    const key = period ? 'periodKey' : 'name';
    const seen = new Set<string>();
    return rows(value,path).map((entry,index) => {
      const location = path + '[' + index + ']';
      const row = record(entry,[key,'totals','services'],location);
      const keyPath = location + '.' + key;
      const name = period ? periodKey(row[key],period,keyPath) : label(row[key],keyPath);
      if (seen.has(name)) reject('detail',keyPath);
      seen.add(name);
      return {name,totalCost:total(row.totals,location + '.totals'),services:services(row.services,location + '.services')};
    }).sort((a,b) => compare(a.name,b.name));
  }

  const report:VercelUsageReport = {
    from,to,context:label(root.context,'context'),costUnit,totalCost:total(root.totals,'totals'),
    services:services(root.services,'services'),creditBalance:balance(root.creditBalance,costUnit),breakdown:null,groupBy:null
  };
  if (root.breakdown !== undefined) {
    const row = record(root.breakdown,['period','data'],'breakdown');
    const period = choice(row.period,['daily','weekly','monthly'],'breakdown.period');
    report.breakdown = {period,data:detail(row.data,'breakdown.data',period)};
  }
  if (root.groupBy !== undefined) {
    const row = record(root.groupBy,['dimension','data'],'groupBy');
    const dimension = choice(row.dimension,['project','region'],'groupBy.dimension');
    report.groupBy = {dimension,data:detail(row.data,'groupBy.data')};
  }
  return report;
}

export function parseVercelCliUsage(source:string):Result {
  if (typeof source !== 'string') return {state:'invalid',issue:{code:'json'}};
  if (source.length > vercelUsageLimits.bytes || new TextEncoder().encode(source).length > vercelUsageLimits.bytes) {
    return {state:'invalid',issue:{code:'limit'}};
  }
  let parsed:unknown;
  try { parsed = parseLosslessJson(source.replace(/^\uFEFF/,''),{rejectDuplicateKeys:true}); }
  catch { return {state:'invalid',issue:{code:'json'}}; }
  try { return {state:'ready',dataset:readReport(parsed)}; }
  catch (error) {
    if (error instanceof FormatError) return {state:'invalid',issue:error.issue};
    throw error;
  }
}
