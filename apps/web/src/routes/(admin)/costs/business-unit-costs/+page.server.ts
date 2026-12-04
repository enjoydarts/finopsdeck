import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { readForm } from '$lib/server/forms';
import { providerConnections } from '$lib/server/data';
import { businessCostProviders,businessUnitCountScope,businessUnitKinds,businessUnitQuantity,createBusinessUnitCount,
  listBusinessUnitCounts,loadBusinessUnitCost,newBusinessUnitCount,removeBusinessUnitCount,updateBusinessUnitCount
} from '$lib/server/business-unit-costs';

const pageSize=20;
const route='/costs/business-unit-costs';
function field(form: FormData, name: string) {
  const values=form.getAll(name);
  return values.length===1 && typeof values[0]==='string' ? values[0].trim() : undefined;
}

export const load: PageServerLoad = async ({locals,url})=>{
  const now=new Date();
  const yesterday=new Date(now.getTime()-86_400_000).toISOString().slice(0,10);
  const db=locals.env.DB;
  const pageText=url.searchParams.get('page') ?? '';
  const page=/^[1-9]\d{0,4}$/.test(pageText) ? Number(pageText) : 1;
  const requested=url.searchParams.getAll('countId');
  const selected=businessUnitCountScope.safeParse({countId:requested.length===1 ? requested[0] : undefined});
  const [accounts,projects,rows,report]=await Promise.all([
    providerConnections(db).then(connections=>connections.filter(({providerId})=>businessCostProviders.some(id=>id===providerId))
      .map(({id,label,providerId})=>({id,label,providerId}))),
    db.prepare('SELECT id,name FROM projects ORDER BY name COLLATE NOCASE,id').all<{id:string;name:string}>(),
    listBusinessUnitCounts(db,(page-1)*pageSize,pageSize+1),
    selected.success ? loadBusinessUnitCost(db,selected.data.countId,now) : null
  ]);
  return {accounts,projects:projects.results,rows:rows.slice(0,pageSize),page,hasNext:rows.length>pageSize,
    report,hasSelection:requested.length>0,yesterday,units:businessUnitKinds};
};

export const actions: Actions = {
  create: async ({locals,request})=>{
    const form=await readForm(request,locals.locale,1024);
    const projectId=field(form,'projectId');
    const input={connectionId:field(form,'connectionId'),projectId:projectId==='' ? null : projectId,
      from:field(form,'from'),to:field(form,'to'),unit:field(form,'unit'),quantity:field(form,'quantity')};
    const parsed=newBusinessUnitCount.safeParse(input);
    if (!parsed.success) return fail(400,{input,error:'businessCost.invalid'});
    const id=await createBusinessUnitCount(locals.env.DB,parsed.data,new Date());
    if (!id) return fail(400,{input,error:'businessCost.invalid'});
    redirect(303,route+'?countId='+id);
  },
  update: async ({locals,request})=>{
    const form=await readForm(request,locals.locale,1024);
    const id=field(form,'id') ?? '';
    const revision=field(form,'revision') ?? '';
    const quantity=field(form,'quantity') ?? '';
    if (!businessUnitQuantity.safeParse(quantity).success) return fail(400,{error:'businessCost.invalidCount'});
    if (!await updateBusinessUnitCount(locals.env.DB,id,revision,quantity,new Date())) return fail(409,{error:'businessCost.changed'});
    redirect(303,route+'?countId='+id);
  },
  remove: async ({locals,request})=>{
    const form=await readForm(request,locals.locale,1024);
    if (!await removeBusinessUnitCount(locals.env.DB,field(form,'id') ?? '',field(form,'revision') ?? '')) {
      return fail(409,{error:'businessCost.changed'});
    }
    redirect(303,route);
  }
};
