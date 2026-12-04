import { fail,redirect } from '@sveltejs/kit';
import { nextContractRenewal,contractAmounts } from '../../../../../../../packages/pricing/src/contract-schedule.ts';
import { cloudflareRegistrarDomain } from '../../../../../../../packages/providers/cloudflare/registrar.ts';
import { ProviderError } from '../../../../../../../packages/plugin-sdk/src/index.ts';
import { findProvider } from '$lib/providers';
import { connection,connections } from '$lib/server/data';
import { listContracts,saveContract } from '$lib/server/contracts';
import { getContractReminderSettings,saveContractReminderSettings } from '$lib/server/contract-reminders';
import { loadFixedCostForecast } from '$lib/server/fixed-cost-forecast';
import { readContractInput } from '$lib/server/contract-forms';
import { readForm } from '$lib/server/forms';
import type { Actions,PageServerLoad } from './$types';

const pageSize = 250;
const paymentPageSize = 50;

export const load: PageServerLoad = async ({ locals,url }) => {
  const db = locals.env.DB;
  const current = new Date();
  const page = Number(url.searchParams.get('page') ?? 1);
  const pageNumber = Number.isSafeInteger(page) && page >= 1 && page <= 200 ? page : 1;
  const rawPayments = Number(url.searchParams.get('payments') ?? 1);
  const paymentPage = Number.isSafeInteger(rawPayments) && rawPayments >= 1 && rawPayments <= 25 ? rawPayments : 1;
  const [contracts,available,projects,forecast,reminders] = await Promise.all([
    listContracts(db,(pageNumber - 1) * pageSize),
    connections(db,250),
    db.prepare('SELECT id,name FROM projects ORDER BY name,id LIMIT 250').all<{id:string;name:string}>(),
    loadFixedCostForecast(db,current),
    getContractReminderSettings(db)
  ]);
  const today = current.toISOString().slice(0,10);
  return {
    contracts:contracts.slice(0,pageSize).map(contract => ({ ...contract,quote:contractAmounts(contract,contract.cadence),
      nextRenewalOn: contract.archivedAt === null ? nextContractRenewal(contract,today) : null })),
    connections:available.filter(({providerId}) => findProvider(providerId)?.synthetic === false),
    projects:projects.results,reminders,today,page:pageNumber,hasNext:contracts.length > pageSize,
    forecast:{...forecast,rows:forecast.rows.slice((paymentPage-1)*paymentPageSize,paymentPage*paymentPageSize)},
    paymentPage,hasMorePayments:forecast.rows.length > paymentPage*paymentPageSize
  };
};

export const actions: Actions = {
  draft: async ({locals,request}) => {
    const form = await readForm(request,locals.locale,1024);
    const connectionId = form.get('registrarConnection');
    if ([...form].length !== 2 || typeof connectionId !== 'string' || !connectionId || connectionId.length > 128) {
      return fail(400,{error:'error.invalidForm' as const});
    }
    let domainName: string;
    try {
      domainName = cloudflareRegistrarDomain(form.get('registrarDomain'));
    } catch (cause) {
      if (cause instanceof ProviderError) return fail(400,{error:'error.invalidForm' as const});
      throw cause;
    }
    const linked = await connection(locals.env.DB,connectionId);
    if (linked?.providerId !== 'cloudflare' || linked.status === 'paused') return fail(400,{error:'error.invalidForm' as const});
    return {registrarDraft:{domainName,name:domainName.length <= 100 ? domainName : '',connectionId:linked.id,
      cadence:'yearly' as const,startsOn:'',firstRenewalOn:'',currency:''}};
  },
  create: async ({ request,locals }) => {
    const input = readContractInput(await readForm(request,locals.locale));
    if (!input) return fail(400,{error:'error.invalidForm' as const});
    const result = await saveContract(locals.env.DB,input);
    if (result.status === 'saved') redirect(303,'/costs/contracts/' + encodeURIComponent(result.id));
    if (result.status === 'limit') return fail(409,{error:'contracts.limit' as const,input});
    return fail(400,{error:'error.invalidForm' as const,input});
  },
  reminders: async ({ request,locals }) => {
    const value = (await readForm(request,locals.locale)).get('enabled');
    if (value !== null && value !== 'on') return fail(400,{error:'error.invalidForm' as const});
    await saveContractReminderSettings(locals.env.DB,value === 'on');
    return {success:'settings.saved' as const};
  }
};
