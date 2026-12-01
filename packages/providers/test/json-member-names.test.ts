import assert from 'node:assert/strict'
import test from 'node:test'
import {createProviderHttp,decimal,object,parseLosslessJson,ProviderError} from '../../plugin-sdk/src/index.ts'
import {aircloudRoutes} from '../../plugin-sdk/src/aircloud.ts'
import {findProvider} from '../src/index.ts'

test('strict monetary JSON compares decoded names per object and preserves numeric tokens',()=>{
  const strict={rejectDuplicateKeys:true}
  for(const input of ['{"x":1,"x":2}',String.raw`[{"dc":1,"\u0064c":3}]`,
    String.raw`{"x":{"\"":1,"\u0022" : 2}}`,String.raw`{"😀":1,"\ud83d\ude00":2}`]) {
    assert.throws(()=>parseLosslessJson(input,strict),ProviderError)
  }
  const parsed=object(parseLosslessJson(String.raw`{"x":9007199254740993.4001,"note":"} { \"x\":2","list":[{"x":5},{"x":6}],"empty":{}}`,strict))
  assert.equal(decimal(parsed.x),'9007199254740993.4001')
  assert.equal(decimal(object(parseLosslessJson('{"x":1,"x":2}')).x),'2')
})
test('Aircloud and MatMul also reject duplicate JSON members at the HTTP boundary',async()=>{
  const duplicate=async()=>new Response('{"a":{"x":1,"x":3}}',{headers:{'Content-Type':'application/json'}})
  for(const [id,path,credentials] of [
    ['aircloud',aircloudRoutes.balance,{apiKey:'fixture',billingAccountUuid:'12345678-1234-4123-8123-123456789012'}],
    ['matmul_cloud','/v1/billing/',{apiKey:'fixture'}]
  ] as const) {
    const http=createProviderHttp(findProvider(id)!,{path,auth:'bearer'},credentials,duplicate)
    await assert.rejects(http.get(),(e:unknown)=>e instanceof ProviderError && e.code==='invalid_response')
  }
})
