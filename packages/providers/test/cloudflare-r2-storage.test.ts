import assert from 'node:assert/strict'
import test from 'node:test'
import {parseLosslessJson} from '../../plugin-sdk/src/index.ts'
import {cloudflareR2Storage} from '../cloudflare/r2-storage.ts'
import {findProvider} from '../src/catalog.ts'

const ctx = {
  manifest:findProvider('cloudflare')!, asOf:'2026-12-03T00:00:00.000Z',
  collectedAt:'2026-12-03T00:00:01.000Z', resourceId:'account'
}

const response = (result: string) => parseLosslessJson(`{"success":true,"errors":[],"messages":[],"result":${result}}`)

test('R2 preserves class and state for each reported account storage gauge', () => {
  const points = cloudflareR2Storage(response(`{
    "standard": {
      "published": {"metadataSize": 9007199254740993, "objects": 0, "payloadSize": 3},
      "uploaded": {"metadataSize": 4, "objects": 5, "payloadSize": 6}
    },
    "infrequentAccess": {
      "published": {"metadataSize": 7, "objects": 8, "payloadSize": 9},
      "uploaded": {"metadataSize": 10, "objects": 11, "payloadSize": 12}
    }
  }`),ctx)
  assert.deepEqual(Object.fromEntries(points.map(point => [point.metricId,[point.value,point.unit]])),{
    'cloudflare.r2_storage_standard_published_metadata_bytes':['9007199254740993','bytes'],
    'cloudflare.r2_storage_standard_published_objects':['0','count'],
    'cloudflare.r2_storage_standard_published_payload_bytes':['3','bytes'],
    'cloudflare.r2_storage_standard_uploaded_metadata_bytes':['4','bytes'],
    'cloudflare.r2_storage_standard_uploaded_objects':['5','count'],
    'cloudflare.r2_storage_standard_uploaded_payload_bytes':['6','bytes'],
    'cloudflare.r2_storage_infrequent_access_published_metadata_bytes':['7','bytes'],
    'cloudflare.r2_storage_infrequent_access_published_objects':['8','count'],
    'cloudflare.r2_storage_infrequent_access_published_payload_bytes':['9','bytes'],
    'cloudflare.r2_storage_infrequent_access_uploaded_metadata_bytes':['10','bytes'],
    'cloudflare.r2_storage_infrequent_access_uploaded_objects':['11','count'],
    'cloudflare.r2_storage_infrequent_access_uploaded_payload_bytes':['12','bytes']
  })
  assert.equal(points.length,12)
  for (const {metricId,value,unit,...point} of points) {
    assert.deepEqual(point,{
      kind:'gauge', resourceId:'account', observedAt:ctx.collectedAt, source:'api',
      quality:'actual', coverage:'account', completeness:'unknown'
    },metricId)
  }
})

test('R2 emits no fabricated gauges for missing data or unrecognized fields', () => {
  for (const result of ['{}','{"standard":{},"infrequentAccess":{"uploaded":{}}}']) {
    assert.deepEqual(cloudflareR2Storage(response(result),ctx),[])
  }
  const points = cloudflareR2Storage(response(`{
    "futureClass": {"published": {"objects": 58}},
    "infrequentAccess": {"futureState": {"objects": 8}, "uploaded": {"objects": 32, "unknown": 123}}
  }`),ctx)
  assert.deepEqual(points.map(point => [point.metricId,point.value]),[
    ['cloudflare.r2_storage_infrequent_access_uploaded_objects','32']
  ])
})

test('R2 rejects unusable account metrics envelopes', () => {
  for (const body of [
    'null', '[]', '{"standard":{"published":{"objects":1}}}',
    '{"success":false,"errors":[],"result":{}}',
    '{"success":true,"errors":null,"result":{}}',
    '{"success":true,"errors":[{"code":1000,"message":"fixture error"}],"result":{}}',
    '{"success":true,"errors":[],"messages":false,"result":{}}',
    '{"success":true,"errors":[],"messages":[13],"result":{}}',
    '{"success":true,"errors":[],"result":[]}'
  ]) assert.throws(() => cloudflareR2Storage(parseLosslessJson(body),ctx),{code:'invalid_response'},body)
})

test('R2 rejects malformed documented storage classes, states, and quantities', () => {
  for (const result of [
    '{"standard":null}', '{"infrequentAccess":[]}', '{"standard":{"published":false}}',
    ...['-1','0.25','"10"','true','null','{}','[]'].map(objects =>
      `{"standard":{"published":{"objects":${objects},"metadataSize":2}}}`)
  ]) assert.throws(() => cloudflareR2Storage(response(result),ctx),{code:'invalid_response'},result)
})
