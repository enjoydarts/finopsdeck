import assert from 'node:assert/strict'
import test from 'node:test'
import {JsonNumber, ProviderError} from '../../plugin-sdk/src/index.ts'
import {readPosthogNativeUsage} from '../posthog/native-usage.ts'

const now = '2026-09-15T10:00:00.000Z'
const cycle = {interval:'month',current_period_start:'2026-09-01T00:00:00Z',current_period_end:'2026-10-01T00:00:00Z'}
const reportedDate = '2026-09-14'
const summary = {usage_key:'events',usage:new JsonNumber('9007199254740993'),limit:new JsonNumber('10000000000000001'),
  todays_usage:'120',quota_limiting_suspended_until:null}
const product = {kind:'product',key:'product_analytics',usage_key:'events',usage_limit:summary.limit,current_usage:'9007199254741113',addons:[]}
const catalogItem = {...product,name:'Product analytics',unit:'event',free_allocation:'1000000'}
const usage = {billing_period:cycle,usage_reported_through:reportedDate,usage_summary:[summary],products:[product]}
const catalog = {results:[catalogItem]}
const empty = {metrics:[],resources:[]}
const invalid = (cause: unknown) => cause instanceof ProviderError && cause.code === 'invalid_response'

test('reads exact reported consumption and the matching finite ceiling on the provider billing cycle', () => {
  const details = {resourceId:'product/product_analytics',unit:'count',periodStart:'2026-09-01T00:00:00.000Z',
    periodEnd:'2026-10-01T00:00:00.000Z',reportedDate}
  assert.deepEqual(readPosthogNativeUsage(usage,catalog,now),{
    metrics:[['native_product_usage','9007199254740993',details],
      ['native_product_usage_limit','10000000000000001',{...details,quotaLimitKind:'finite'}]],
    resources:[{id:details.resourceId,name:'Product analytics (event)'}]
  })
})

test('keeps zero, omits null and withholds limits without matching usage endpoint evidence', () => {
  for (const [used,limit,itemLimit,expected] of [
    ['0','0','0',[['native_product_usage','0'],['native_product_usage_limit','0']]],
    [null,'0','0',[['native_product_usage_limit','0']]],
    ['0','8','9',[['native_product_usage','0']]],
    ['0',null,'0',[['native_product_usage','0']]],
    ['0','9',null,[['native_product_usage','0']]],
    [null,null,null,[]]
  ] as const) {
    const page = readPosthogNativeUsage({...usage,usage_summary:[{...summary,usage:used,limit}],
      products:[{...product,usage_limit:itemLimit}]},catalog,now)
    assert.deepEqual(page.metrics.map(([id,value]) => [id,value]),expected)
    assert.equal(page.resources.length,expected.length ? 1 : 0)
  }
})

test('keeps the configured limit amount when enforcement is suspended or unknown', () => {
  for (const [suspendedUntil,expected] of [
    [undefined,undefined],['2026-09-16T10:00:00Z',undefined],[now,'finite'],[null,'finite']
  ] as const) {
    const page = readPosthogNativeUsage({...usage,usage_summary:[{...summary,quota_limiting_suspended_until:suspendedUntil}]},catalog,now)
    const limit = page.metrics.find(([id]) => id === 'native_product_usage_limit')
    assert.equal(limit?.[1],'10000000000000001')
    assert.equal(limit?.[2]?.quotaLimitKind,expected)
  }
})

test('maps raw catalog units for products and add-ons without converting by their display divisor', () => {
  for (const [native,expected] of [['event','count'],['trigger event','count'],['recording','count'],
    ['mobile recording','count'],['survey response','count'],['exception','count'],['dispatch','count'],
    ['request','requests'],['row','rows'],['ingested MB','megabytes'],['MB','megabytes'],
    ['credit','credits'],['email','emails'],['MB-day',null],['GiB',null],[null,null]] as const) {
    const addon = {kind:'addon',key:'child',usage_key:'child_usage',usage_limit:null}
    const parent = {...product,usage_key:null,addons:[addon]}
    const catalogParent = {...catalogItem,usage_key:null,addons:[{...addon,name:'Child',unit:native,display_unit:'GB',display_divisor:'1000'}]}
    const {metrics} = readPosthogNativeUsage({...usage,products:[parent],usage_summary:[{usage_key:'child_usage',usage:'1300',limit:null}]},
      {results:[catalogParent]},now)
    assert.deepEqual(metrics.map(([,value,details]) => [value,details?.resourceId,details?.unit]),
      expected ? [['1300','product/product_analytics/addon/child',expected]] : [])
  }
})

test('validates report date, both endpoints of the active cycle, and its interval independently', () => {
  const read = (billing_period: unknown, usage_reported_through: unknown, observedAt = now) =>
    readPosthogNativeUsage({...usage,billing_period,usage_reported_through},catalog,observedAt)
  assert.deepEqual(read(null,reportedDate),empty)
  assert.deepEqual(read(cycle,null),empty)
  assert.deepEqual(read({...cycle,current_period_start:null},reportedDate),empty)
  assert.equal(read({...cycle,interval:'year',current_period_start:'2025-10-01T00:00:00Z'},reportedDate).metrics.length,2)
  for (const day of ['2026-02-30','2026-08-31','2026-09-16','2026-09-14T00:00:00Z',undefined]) {
    assert.throws(() => read(cycle,day),invalid)
  }
  assert.throws(() => read(null,'2026-02-30'),invalid)
  assert.throws(() => read({...cycle,current_period_start:'2026-09-31T00:00:00Z'},null),invalid)
  assert.throws(() => read({...cycle,current_period_end:cycle.current_period_start},reportedDate),invalid)
  assert.throws(() => read({...cycle,interval:'week'},reportedDate),invalid)
  assert.throws(() => read(cycle,reportedDate,cycle.current_period_end),invalid)
  assert.throws(() => read(cycle,'2026-09-01','2026-08-30T23:59:59.000Z'),invalid)
})

test('requires a unique meter owner in both trees and matching parent, typed identity and meter', () => {
  const addon = {kind:'addon',key:'enhanced_persons',usage_key:'enhanced_persons_events',usage_limit:null}
  const addonCatalog = {...addon,name:'Identified events',unit:'event'}
  const shared = {...addon,key:'group_analytics'}
  const catalogShared = {...addonCatalog,key:shared.key}
  const meter = {usage_key:addon.usage_key,usage:'50',limit:null}
  const singleUsage = {...usage,products:[{...product,addons:[addon]}],usage_summary:[meter]}
  const singleCatalog = {results:[{...catalogItem,addons:[addonCatalog]}]}
  assert.equal(readPosthogNativeUsage(singleUsage,singleCatalog,now).metrics.length,1)
  for (const [usageResponse,catalogResponse] of [
    [singleUsage,{results:[{...catalogItem,addons:[addonCatalog,catalogShared]}]}],
    [{...singleUsage,products:[{...product,addons:[addon,shared]}]},singleCatalog],
    [singleUsage,{results:[{...catalogItem,key:'different_parent',addons:[addonCatalog]}]}],
    [singleUsage,{results:[{...catalogItem,addons:[{...addonCatalog,usage_key:'different_meter'}]}]}]
  ] as const) assert.deepEqual(readPosthogNativeUsage(usageResponse,catalogResponse,now),empty)
})

test('rejects malformed schema, duplicated rows, invalid identifiers and inexact integer counts', () => {
  for (const bad of [
    {...usage,usage_summary:null}, {...usage,products:null},
    {...usage,usage_summary:[summary,summary]}, {...usage,products:[product,product]},
    {...usage,products:[{...product,key:'../product'}]}, {...usage,products:[{...product,kind:'addon'}]},
    {...usage,usage_summary:[{...summary,usage:'1.5'}]}, {...usage,usage_summary:[{...summary,limit:'-5'}]},
    {...usage,usage_reported_through:null,products:[{...product,addons:false}]}
  ]) assert.throws(() => readPosthogNativeUsage(bad,catalog,now),invalid)
  assert.throws(() => readPosthogNativeUsage(usage,{results:[catalogItem,catalogItem]},now),invalid)
  assert.throws(() => readPosthogNativeUsage(usage,{results:[{...catalogItem,unit:{}}]},now),invalid)
})
