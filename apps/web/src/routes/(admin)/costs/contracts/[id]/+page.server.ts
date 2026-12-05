import { error,fail } from '@sveltejs/kit';
import { z } from 'zod';
import { contractAmounts,isContractDate,nextContractRenewal } from '../../../../../../../../packages/pricing/src/contract-schedule.ts';
import { findProvider } from '$lib/providers';
import { t } from '$lib/i18n';
import { connection,connections } from '$lib/server/data';
import {
  archiveContract,cloudflareFixedInvoiceGeneration,getContract,listContractLinks,listEligibleCharges,linkContractCharge,loadContractLinkForRenewal,
  recordCloudflareFixedInvoice,saveContract,unlinkContractCharge
} from '$lib/server/contracts';
import { readCloudflareFixedInvoice,readContractInput,readContractMatch,readContractRevision } from '$lib/server/contract-forms';
import { readForm } from '$lib/server/forms';
import type { Actions,PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals,params,url }) => {
  const db = locals.env.DB;
  const contract = z.uuid().safeParse(params.id).success ? await getContract(db,params.id) : null;
  if (!contract) error(404,t(locals.locale,'error.notFound'));
  const now = new Date().toISOString().slice(0,10);
  const requested = url.searchParams.get('renewalOn');
  const renewalOn = isContractDate(requested) ? requested : nextContractRenewal(contract,now.slice(0,7) + '-01');
  const [available,current,projects,links,selectedLink,eligible] = await Promise.all([
    connections(db,250),
    contract.connectionId ? connection(db,contract.connectionId) : null,
    db.prepare('SELECT id,name FROM projects ORDER BY name,id LIMIT 250').all<{id:string;name:string}>(),
    listContractLinks(db,contract.id),
    renewalOn ? loadContractLinkForRenewal(db,contract.id,renewalOn) : null,
    contract.archivedAt === null && renewalOn ? listEligibleCharges(db,contract.id,renewalOn) : []
  ]);
  if (current && !available.some(item => item.id === current.id)) available.push(current);
  if (contract.projectId && !projects.results.some(item => item.id === contract.projectId)) {
    const project = await db.prepare('SELECT id,name FROM projects WHERE id = ?')
      .bind(contract.projectId).first<{id:string;name:string}>();
    if (project) projects.results.push(project);
  }
  if (selectedLink && !links.some(item => item.id === selectedLink.id)) links.unshift(selectedLink);
  const quote = contractAmounts(contract,contract.cadence);
  const offerCloudflareInvoice = !!locals.member && locals.member.role !== 'viewer' &&
    current?.providerId === 'cloudflare' && current.status !== 'paused' && contract.archivedAt === null &&
    quote.payable !== null && renewalOn !== null && nextContractRenewal(contract,renewalOn) === renewalOn;
  const generation = offerCloudflareInvoice ? await cloudflareFixedInvoiceGeneration(db,current.id) : null;
  return {
    contract,quote,renewalOn,links,eligible,canRecordCloudflareInvoice:generation!==null,cloudflareInvoiceGeneration:generation,
    nextRenewalOn: contract.archivedAt === null ? nextContractRenewal(contract,now) : null,
    connections:available.filter(({providerId}) => findProvider(providerId)?.synthetic === false),projects:projects.results,
    providerId:current?.providerId ?? null
  };
};

export const actions: Actions = {
  save: async ({ request,locals,params }) => {
    const form = await readForm(request,locals.locale);
    const revision = readContractRevision(form);
    const input = readContractInput(form);
    if (!revision || !input) return fail(400,{error:'error.invalidForm' as const});
    const result = await saveContract(locals.env.DB,input,params.id,revision);
    if (result.status === 'saved') return {success:'settings.saved' as const};
    if (result.status === 'locked') return fail(409,{error:'contracts.locked' as const,input});
    if (result.status === 'invalid') return fail(400,{error:'error.invalidForm' as const,input});
    return fail(409,{error:'error.conflict' as const,input});
  },
  archive: async ({ request,locals,params }) => {
    const revision = readContractRevision(await readForm(request,locals.locale));
    if (!revision) return fail(400,{error:'error.invalidForm' as const});
    if (!await archiveContract(locals.env.DB,params.id,revision)) return fail(409,{error:'error.conflict' as const});
    return {success:'settings.saved' as const};
  },
  link: async ({ request,locals,params }) => {
    const form = await readForm(request,locals.locale);
    const revision = readContractRevision(form);
    const renewalOn = form.get('renewalOn');
    const match = readContractMatch(form);
    if (!revision || !isContractDate(renewalOn) || !match) {
      return fail(400,{error:'error.invalidForm' as const});
    }
    if (!await linkContractCharge(locals.env.DB,params.id,revision,renewalOn,match.key,match.evidence)) {
      return fail(409,{error:'error.conflict' as const});
    }
    return {success:'settings.saved' as const};
  },
  recordCloudflareInvoice: async ({request,locals,params}) => {
    const form = await readForm(request,locals.locale,2048);
    const revision = readContractRevision(form);
    const renewalOn = form.get('renewalOn');
    const entry = readCloudflareFixedInvoice(form);
    if (!revision || !isContractDate(renewalOn) || !entry) return fail(400,{error:'error.invalidForm' as const});
    if (!await recordCloudflareFixedInvoice(
      locals.env.DB,locals.env.DATA_ENCRYPTION_KEY_V1,params.id,revision,renewalOn,entry.generation,entry.input,new Date()
    )) return fail(422,{error:'contracts.cloudflareInvoiceNotMatched' as const});
    return {success:'settings.saved' as const};
  },
  unlink: async ({ request,locals,params }) => {
    const form = await readForm(request,locals.locale);
    const revision = readContractRevision(form);
    const linkId = form.get('linkId');
    if (!revision || typeof linkId !== 'string' || !z.uuid().safeParse(linkId).success) {
      return fail(400,{error:'error.invalidForm' as const});
    }
    if (!await unlinkContractCharge(locals.env.DB,params.id,revision,linkId)) return fail(409,{error:'error.conflict' as const});
    return {success:'settings.saved' as const};
  }
};
