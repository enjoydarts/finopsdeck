import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CollectionPage, CollectionSource, ProviderObservation } from '../../../packages/plugin-sdk/src/index.ts';
import { mapCostRecords } from '../../../packages/providers/src/cost-mapping.ts';
import { prepareMoonshotProductProof, readMoonshotProductProof } from '../src/lib/server/moonshot-product-proof.ts';

const day = '2026-12-02';
const at = '2026-12-02T23:00:00.000Z';
const id = 'product/inference/API/Kimi%2FK2';
const source = {id:'moonshot-admin-product-bills',status:'available'} as const;
const evidence = {billingAccountId:'china/test-org',currency:'CNY',reportedDate:day} as const;
const accountIds = ['daily_billed_fee','daily_recharge_deduction','daily_voucher_deduction'];
const productIds = ['daily_product_fee','daily_product_recharge_deduction','daily_product_voucher_deduction'];
const amounts = ['92233720368547.75807','92233720368547.75806','0.00001'];

function readings(values:string[], resourceId = 'account'):ProviderObservation[] {
  const account = resourceId==='account';
  return (account ? accountIds : productIds).map((metric,index) => ({
    metricId:'moonshot.'+metric,resourceId,value:values[index]!,kind:account && index===0 ? 'cost' : 'gauge',
    coverage:account ? 'account' : 'resource',source:'api',quality:'actual',unit:'money',currency:'CNY',
    completeness:'complete',reportedDate:day,periodStart:'2026-12-01T16:00:00.000Z',
    periodEnd:'2026-12-02T16:00:00.000Z',observedAt:at,
    ...(account && index===0 ? {costEvidence:{billingAccountId:evidence.billingAccountId}} : {})
  }));
}

function page(observations:ProviderObservation[], products:readonly CollectionSource[] = [source]):CollectionPage {
  return {observations,moonshotBillingEvidence:evidence,sources:[
    {id:'moonshot-admin-organization',status:'available'},{id:'moonshot-admin-daily-bills',status:'available'},...products]};
}

const account = readings(amounts);
const record = (await mapCostRecords('moonshot','wallet',account))[0]!;
const points = [...account,...readings(amounts,id)];
const proof = {cash:amounts[1]!,voucher:amounts[2]!,products:[{
  id,label:'inference · API · Kimi/K2',amount:amounts[0]!,cash:amounts[1]!,voucher:amounts[2]!
}]};

test('reconciles both deductions at the native int64 boundary and preserves the original product identity',()=>{
  assert.deepEqual(prepareMoonshotProductProof({...page(points),error:'unauthorized'},record),proof);
  assert.deepEqual(readMoonshotProductProof(JSON.stringify(proof),amounts[0]!),proof);
  for (const value of ['92233720368547.75808','1.000001','0.0','00','1e-5','0.00001\n','-0','-1']) {
    const invalidAmounts = [value,value,'0'];
    const balanced = {...proof,cash:value,voucher:'0',products:[{...proof.products[0]!,amount:value,cash:value,voucher:'0'}]};
    assert.equal(readMoonshotProductProof(JSON.stringify(balanced),value),null,value);
    assert.equal(prepareMoonshotProductProof(page([...readings(invalidAmounts),...readings(invalidAmounts,id)]),
      {...record,reportedCost:value}),null,value);
  }
});

test('requires each funding axis of the account and of every product to reconcile',()=>{
  const funding = readings(['1','0.5','0.5']);
  const small = {...record,reportedCost:'1'};
  const good = [...funding,...readings(['0.3','0.1','0.2'],id),...readings(['0.7','0.4','0.3'],'product/Q/A/B')];
  const result = prepareMoonshotProductProof(page(good.reverse()),small);
  assert.deepEqual(result?.products.map(row=>row.amount),['0.7','0.3']);
  for (const observations of [
    [...readings(['1','0.4','0.6']),...readings(['1','0.5','0.5'],id)],
    [...readings(['1','0.4','0.5']),...readings(['1','0.4','0.5'],id)],
    [...funding,...readings(['0.4','0.1','0.2'],id),...readings(['0.6','0.4','0.3'],'product/Q/A/B')],
    [...funding,...readings(['0.9','0.4','0.5'],id)]
  ]) assert.equal(prepareMoonshotProductProof(page(observations),small),null);
});

test('requires three unique actual readings with matching bill date, period, received time, currency and scope',()=>{
  for (let i=0;i<points.length;i++) {
    assert.equal(prepareMoonshotProductProof(page(points.filter((_,j)=>j!==i)),record),null);
    assert.equal(prepareMoonshotProductProof(page([...points,points[i]!]),record),null);
    for (const patch of [
      {source:'fixture'},{quality:'estimated'},{kind:'limit'},{unit:'count'},{completeness:'partial'},
      {reportedDate:'2026-12-01'},{periodStart:at},{periodEnd:at},{observedAt:'2026-12-02T23:00:00.001Z'},
      {currency:'USD'},{currency:undefined},{resourceId:'project/wrong'},{coverage:i<3?'resource':'account'},
      {providerUpdatedAt:at},{resetAt:at},{quotaLimitKind:'finite'},{quotaAccountId:'other'},{costEvidence:{billingAccountId:'china/other'}},
      {value:'nan'},{value:'-0.1'},{value:'0.100000'}
    ] as const) {
      const changed = points.map((p,j) => i===j ? {...p,...patch} : p);
      assert.equal(prepareMoonshotProductProof(page(changed),record),null,points[i]!.metricId+' '+JSON.stringify(patch));
    }
  }
  for(const sources of [[],[source,source],[{...source,status:'unavailable'}],[{...source,error:'unauthorized'}],
    [{...source,restriction:'plan_required'}],[{...source,status:'no_data'}]] as const) {
    assert.equal(prepareMoonshotProductProof(page(points,sources),record),null);
  }
  assert.equal(prepareMoonshotProductProof({...page(points),nextCursor:'unfinished'},record),null);
});

test('only a successful empty inventory for a verified zero bill proves an empty breakdown',()=>{
  const zero = readings(['0','0','0']);
  const zeroRecord = {...record,reportedCost:'0'};
  assert.equal(prepareMoonshotProductProof(page(zero),zeroRecord),null);
  const empty = [{...source,status:'no_data'}] as const;
  assert.deepEqual(prepareMoonshotProductProof(page(zero,empty),zeroRecord),{cash:'0',voucher:'0',products:[]});
  assert.equal(prepareMoonshotProductProof(page(account,empty),record),null);
  assert.equal(prepareMoonshotProductProof(page([...zero,...readings(['0','0','0'],id)],empty),zeroRecord),null);
});

test('withholds credentials, unsafe components, malformed ids and ambiguous encodings',()=>{
  for (const bad of ['product/model/API/sk-admin-example','product/mod/sk-ms-example/Kimi','product/m/API/key(sk-admin-test)',
    'product/m/API/%','product/m/API/kimi%2fk2','product/m/API/a%0A','product/m/API/%20K','product/m//K',
    'product/m/API/K/extra','product/m/API/'+encodeURIComponent('漢'.repeat(65)),'product/m/API/%E2%80%AEKimi']) {
    assert.equal(prepareMoonshotProductProof(page([...account,...readings(amounts,bad)]),record),null,bad);
  }
});

test('stored proof rechecks taxonomy, exact funding, unique rows, and each field before returning it',()=>{
  const row = proof.products[0]!;
  const zeroRow = {id:'product/a/b/c',label:'a · b · c',amount:'0',cash:'0',voucher:'0'};
  for (const invalid of [null,[],{}, {...proof,products:null},{...proof,cash:1},{...proof,cash:'-1'},{...proof,voucher:'0'},
    {...proof,products:[{...row,cash:amounts[0]}]}, {...proof,products:[{...row,label:'unrelated title'}]},
    {...proof,products:[{...row,id:'product/a/b/sk-admin-test'}]}, {...proof,products:[row,zeroRow,zeroRow]},
    {...proof,products:[{...row,extra:'untrusted'}]}
  ]) assert.equal(readMoonshotProductProof(JSON.stringify(invalid),amounts[0]!),null);
  assert.equal(readMoonshotProductProof('{',amounts[0]!),null);
  assert.equal(readMoonshotProductProof(JSON.stringify(proof),'0'),null);
});

test('the product and UTF-8 limits withhold the whole proof and preserve raw readings',()=>{
  const zero = ['0','0','0'];
  const inventory = (n:number,product:string) => [...readings(zero),...Array.from({length:n},
    (_,i)=>readings(zero,'product/a/b/'+encodeURIComponent(product+i))).flat()];
  const zeroRecord = {...record,reportedCost:'0'};
  const bounded = prepareMoonshotProductProof(page(inventory(128,'')),zeroRecord);
  assert.equal(bounded?.products.length,128);
  const tooMany = inventory(129,'');
  assert.equal(prepareMoonshotProductProof(page(tooMany),zeroRecord),null);
  assert.equal(tooMany.length,390);
  assert.equal(prepareMoonshotProductProof(page(inventory(100,'漢'.repeat(15))),zeroRecord),null);
  assert.equal(readMoonshotProductProof(' '.repeat(16*1024)+JSON.stringify(proof),amounts[0]!),null);
});

test('accepts exactly 16 KiB of canonical UTF-8 proof and withholds the next longer product name',()=>{
  const zero = ['0','0','0'];
  const names = Array.from({length:99},(_,i)=>String(i)+'漢'.repeat(6)+'a'.repeat(i===0 ? 19 : 4));
  const make = () => prepareMoonshotProductProof(page([...readings(zero),
    ...names.flatMap(name=>readings(zero,'product/a/b/'+encodeURIComponent(name)))]),{...record,reportedCost:'0'});
  const exact = make();
  assert.ok(exact);
  const json = JSON.stringify(exact);
  assert.equal(Buffer.byteLength(json),16384);
  assert.deepEqual(readMoonshotProductProof(json,'0'),exact);
  names[0]+='a';
  assert.equal(make(),null);
});
