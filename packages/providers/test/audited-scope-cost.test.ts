import assert from 'node:assert/strict'
import {test} from 'node:test'
import {hanzoOrganizationCharge,mapCostRecords,nanogptKeyCharge} from '../src/cost-mapping.ts'
import type {ProviderObservation} from '../../plugin-sdk/src/types.ts'
import {selectMonthlyCostRows,sumCurrency} from '../../../apps/web/src/lib/server/cost-records.ts'

const start='2026-11-20T00:00:00.000Z',end='2026-11-21T00:00:00.000Z',observedAt='2026-11-25T00:00:00.000Z'
const base:ProviderObservation={metricId:hanzoOrganizationCharge,kind:'cost',unit:'money',value:'0',currency:'USD',
  resourceId:'organization/team-a',coverage:'account',source:'api',quality:'actual',completeness:'complete',
  periodStart:start,periodEnd:end,observedAt,costEvidence:{billingAccountId:'team-a',billedCost:'0',effectiveCost:'1',focusInputVersion:'1.4'}}
const key:ProviderObservation={...base,metricId:nanogptKeyCharge,resourceId:'key/31',coverage:'resource',
  costEvidence:{...base.costEvidence,billingAccountId:'key/'+'a'.repeat(64)}}

test('Hanzo and NanoGPT publish only reported USD for a positively identified complete UTC partition',async()=>{
  for(const [provider,point] of [['hanzo',base],['nanogpt',key]] as const){
    const [row]=await mapCostRecords(provider,'original',[point])
    assert.ok(row?.billingAccountKey)
    assert.deepEqual([row.reportedCost,row.billedCost,row.effectiveCost,row.listCost,row.contractedCost,row.focusInputVersion,
      row.billingPeriodStart,row.billingPeriodEnd,row.chargePeriodStart,row.chargePeriodEnd,row.scope],
    ['0',null,null,null,null,null,null,null,start,end,point.coverage])
    assert.deepEqual(await mapCostRecords(provider,'original',[
      {...point,kind:'gauge'},{...point,unit:'xno',currency:undefined},{...point,currency:'JPY'},
      {...point,quality:'estimated'},{...point,completeness:'partial'},{...point,value:'-1'},
      {...point,periodStart:'2026-11-20T00:00:00.000001Z'},{...point,periodEnd:'2026-11-22T00:00:00.000Z'},
      {...point,observedAt:start},{...point,reportedDate:'2026-11-19'},{...point,periodEnd:undefined},
      {...point,resourceId:'account'},{...point,costEvidence:{billingAccountId:'unrelated'}}
    ]),[])
  }
})

test('calendar reports count a repeated NanoGPT key and Hanzo organization once without conflating distinct identities',async()=>{
  const withScope=async(providerId:string,connectionId:string,point:ProviderObservation)=>{
    const [row]=await mapCostRecords(providerId,connectionId,[point])
    assert.ok(row)
    return {...row,providerId}
  }
  const all=await Promise.all([
    withScope('nanogpt','a',{...key,value:'1'}),
    withScope('nanogpt','b',{...key,value:'2',observedAt:end}),
    withScope('nanogpt','c',{...key,value:'3',costEvidence:{billingAccountId:'key/'+'b'.repeat(64)}}),
    withScope('hanzo','d',{...base,value:'5'}),
    withScope('hanzo','e',{...base,value:'6',observedAt:end})
  ])
  const selection=selectMonthlyCostRows(all,all)
  assert.deepEqual(selection.billable.map(row=>row.connectionId),['a','c','d'])
  assert.deepEqual(sumCurrency(selection.billable,'reportedCost'),[{currency:'USD',amount:'9'}])
  assert.deepEqual(sumCurrency(selection.billable,'billedCost'),[])
})

test('AI/ML API maps only complete native USD wallet debits and reconciles multiple keys of one account',async()=>{
  const charge:ProviderObservation={...base,metricId:'aimlapi.daily_reported_model_cost',resourceId:'account',
    reportedDate:start.slice(0,10),value:'0.0123456789',costEvidence:{billingAccountId:'321',billedCost:'1',effectiveCost:'2',focusInputVersion:'1.4'}}
  const points=[charge,{...charge,value:'0.02',observedAt:end},{...charge,value:'0.003',costEvidence:{billingAccountId:'123'}}]
  const rows=await Promise.all(points.map(async(point,index)=>{
    const [row]=await mapCostRecords('aimlapi','conn'+index,[point])
    assert.ok(row?.billingAccountKey)
    assert.deepEqual([row.metricId,row.reportedCost,row.billedCost,row.effectiveCost,row.focusInputVersion,row.billingPeriodStart,
      row.chargePeriodStart,row.chargePeriodEnd,row.reportedDate,row.scope],
      [charge.metricId,point.value,null,null,null,null,start,end,start.slice(0,10),'account'])
    return {...row,providerId:'aimlapi'}
  }))
  assert.equal(rows[0]!.billingAccountKey,rows[1]!.billingAccountKey)
  assert.equal(rows[0]!.sourceRecordKey,rows[1]!.sourceRecordKey)
  assert.notEqual(rows[0]!.billingAccountKey,rows[2]!.billingAccountKey)
  assert.deepEqual(sumCurrency(selectMonthlyCostRows(rows,rows).billable,'reportedCost'),[{currency:'USD',amount:'0.0153456789'}])
  assert.deepEqual(await mapCostRecords('aimlapi','fixture',[
    {...charge,reportedDate:undefined},{...charge,periodStart:'2026-11-20T00:00:00.000001Z'},
    {...charge,resourceId:'key/fixture'},{...charge,completeness:'unknown'},{...charge,value:'-1'},
    {...charge,costEvidence:undefined},{...charge,costEvidence:{billingAccountId:'name@example.invalid'}},
    {...charge,metricId:'aimlapi.daily_key_usage_cost'},{...charge,metricId:'aimlapi.daily_topup_amount'}
  ]),[])
})
