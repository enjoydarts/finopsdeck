import type { CloudflareFixedInvoiceInput, ContractInput } from './contracts.ts';

export function readContractInput(form: FormData): ContractInput | null {
  const values = ['name','amount','currency','cadence','startsOn','endsOn','firstRenewalOn',
    'taxTreatment','taxAmount','projectId','connectionId','url'].map(name => form.get(name));
  if (values.some(value => typeof value !== 'string')) return null;
  const [name,amount,currency,cadence,startsOn,endsOn,firstRenewalOn,taxTreatment,taxAmount,
    projectId,connectionId,url] = values as string[];
  if (cadence !== 'monthly' && cadence !== 'yearly') return null;
  if (taxTreatment !== 'included' && taxTreatment !== 'excluded' && taxTreatment !== 'exempt' && taxTreatment !== 'unknown') return null;
  return {
    name: name!,amount: amount!,currency: currency!,cadence,startsOn: startsOn!,endsOn: endsOn || null,firstRenewalOn: firstRenewalOn!,
    taxTreatment,taxAmount: taxAmount || null,projectId: projectId || null,billingMode: connectionId ? 'connection' : 'manual',
    connectionId: connectionId === 'missing' ? null : connectionId || null,url: url || null
  };
}

export function readContractRevision(form: FormData) {
  const value = form.get('revision');
  if (typeof value !== 'string' || !/^[1-9]\d{0,14}$/.test(value)) return null;
  return Number(value);
}

export function readContractMatch(form: FormData) {
  const value = form.get('match');
  if (typeof value !== 'string' || value.length > 16000) return null;
  try {
    const pair: unknown = JSON.parse(value);
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    const [key,evidence] = pair;
    if (typeof key !== 'string' || !key || key.length > 4096 ||
        typeof evidence !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(evidence)) return null;
    return {key,evidence};
  } catch {
    return null;
  }
}

const fixedInvoiceFields = ['invoiceNumber','lineNumber','issuedOn','serviceStart','serviceEnd','currency','amount','attested'] as const;

export function readCloudflareFixedInvoice(form:FormData):{generation:number;input:CloudflareFixedInvoiceInput} | null {
  const fields = [...fixedInvoiceFields,'renewalOn','revision','connectionGeneration'];
  if ([...form].length !== fields.length || fields.some(field => form.getAll(field).length !== 1)) return null;
  const values = fixedInvoiceFields.map(field => form.get(field));
  if (!values.every(value => typeof value === 'string')) return null;
  const [invoiceNumber,lineNumber,issuedOn,serviceStart,serviceEnd,currency,amount,attested] = values;
  const generation = form.get('connectionGeneration');
  if (attested !== 'yes' || typeof generation !== 'string' || !/^\d{1,15}(?![\s\S])/.test(generation)) return null;
  return {generation:Number(generation),input:{invoiceNumber:invoiceNumber!,lineNumber:lineNumber!,issuedOn:issuedOn!,
    serviceStart:serviceStart!,serviceEnd:serviceEnd!,currency:currency!,amount:amount!,attested:true}};
}
