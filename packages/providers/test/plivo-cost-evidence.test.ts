import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mapCostRecords} from '../src/cost-mapping.ts'
import type {ProviderObservation} from '../../plugin-sdk/src/types.ts'
import {selectMonthlyCostRows,sumCurrency} from '../../../apps/web/src/lib/server/cost-records.ts'

const point:ProviderObservation={
  metricId:'plivo.daily_reported_spend',kind:'cost',unit:'money',value:'-2.155',currency:'INR',
  resourceId:'organization/MA00000001',source:'api',coverage:'account',completeness:'complete',quality:'actual',
  periodStart:'2026-11-01T00:00:00.000Z',periodEnd:'2026-11-02T00:00:00.000Z',observedAt:'2026-11-02T13:00:00.000Z',
  costEvidence:{billingAccountId:'MA00000001',billedCost:'-2.155',focusInputVersion:'1.4'}
}
test('only an identified complete Plivo closed-day account total supplies the reported cost axis',async()=>{
  const rows=await mapCostRecords('plivo','connection-a',[point,
    {...point,metricId:'plivo.daily_product_spend',resourceId:'product/voice'},
    {...point,resourceId:'organization/MA00000002'},
    {...point,coverage:'resource'},
    {...point,periodEnd:'2026-11-02T00:00:00.001Z'},
    {...point,periodStart:'2026-11-01T00:00:00.000000001Z'},
    {...point,completeness:'partial'}
  ])
  assert.equal(rows.length,1)
  const [row]=rows
  assert.equal(row?.reportedCost,'-2.155')
  assert.equal(row?.billingCurrency,'INR')
  assert.ok(row?.billingAccountKey)
  assert.equal(row?.billedCost,null)
  assert.equal(row?.chargePeriodEnd,point.periodEnd)
  assert.equal(row?.billingPeriodEnd,null)
  assert.equal(row?.focusInputVersion,null)
})
test('Plivo replaces the same account and day across connections and currency corrections without merging independent accounts',async()=>{
  const [old] = await mapCostRecords('plivo','one',[point])
  const [current] = await mapCostRecords('plivo','two',[{...point,value:'0',currency:'USD',observedAt:'2026-11-03T13:00:00.000Z'}])
  const [unrelated] = await mapCostRecords('plivo','other',[{...point,value:'3',resourceId:'organization/MA00000002',costEvidence:{billingAccountId:'MA00000002'}}])
  assert.equal(old!.sourceRecordKey,current!.sourceRecordKey)
  const rows=[old!,current!,unrelated!].map(row=>({...row,providerId:'plivo'}))
  const selected=selectMonthlyCostRows(rows,rows.map(row=>({id:row.connectionId,providerId:row.providerId})))
  assert.deepEqual(sumCurrency(selected.billable,'reportedCost'),[{currency:'INR',amount:'3'},{currency:'USD',amount:'0'}])
  assert.equal(selected.ambiguous,false)
})
