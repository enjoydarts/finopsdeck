import assert from 'node:assert/strict'
import test from 'node:test'
import {createProviderHttp,type Endpoint} from '../src/index.ts'
import {findProvider} from '../../providers/src/catalog.ts'

const at='2026-12-01T23:00:00.000Z'
const key={apiKey:'fixture'}
const manifest=findProvider('moonshot')!
const moonshot={...manifest,allowedOrigins:['https://api.moonshot.ai','https://api.moonshot.cn'],fields:[
  ...manifest.fields.filter(field=>field.id!=='region'),{id:'region',kind:'text',labelKey:'region',required:false} as const
]}
const admin={apiKey:'sk-admin-fixture',region:'china'}
const balance={auth:'bearer',path:'/v1/users/me/balance',moonshotRead:'balance'} as const
const usage={auth:'bearer',path:'/v1/admin/organizations/usage/completions',moonshotRead:'usage',pageParameter:'cursor'} as const
const bills={auth:'bearer',path:'/v1/admin/organizations/billings/daily_bills',moonshotRead:'daily-bills'} as const
const productBills={auth:'bearer',path:'/v1/admin/organizations/billings/product_bills',moonshotRead:'product-bills',pageParameter:'cursor'} as const
const noNetwork:typeof fetch=async()=>assert.fail('unexpected outbound request')

test('AI reads bind credentials to the correct fixed origin, read-only route and key type',()=>{
  const deepseek=findProvider('deepseek')!, siliconflow=findProvider('siliconflow')!
  for (const [provider,endpoint,credentials,code] of [
    [deepseek,{path:'/v1/chat/completions',auth:'bearer'},key,'invalid_manifest'],
    [deepseek,{path:'/models?limit=1',auth:'bearer'},key,'invalid_manifest'],
    [deepseek,{path:'/models',auth:'bearer',origin:'https://api.deepseek.com'},key,'invalid_manifest'],
    [siliconflow,{path:'/v1/user/info',auth:'bearer',emptyPost:true},key,'invalid_manifest'],
    [siliconflow,{path:'/v1/models',auth:'bearer',pageParameter:'cursor'},key,'invalid_manifest'],
    [moonshot,{...usage,path:usage.path+'?limit=1'},admin,'invalid_manifest'],
    [moonshot,{...bills,origin:'https://api.moonshot.ai'},admin,'invalid_manifest'],
    [moonshot,{...bills,moonshotRead:'rates'},admin,'invalid_manifest'],
    [moonshot,bills,key,'invalid_credentials'],
    [moonshot,balance,admin,'invalid_credentials'],
    [moonshot,balance,{...key,region:'elsewhere'},'invalid_credentials']
  ] as const) {
    assert.throws(()=>createProviderHttp(provider,endpoint as Endpoint,credentials,noNetwork,undefined,at),{code})
  }
})

test('Kimi native days release at 07:00 UTC+8 and keep identical date filters on cursor requests',async()=>{
  const requests:URL[]=[]
  const fetcher:typeof fetch=async(input,init)=>{
    const url=new URL(String(input))
    requests.push(url)
    assert.equal(url.origin,'https://api.moonshot.cn')
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    assert.equal(init?.credentials,'omit')
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+admin.apiKey)
    return Response.json({data:[],has_more:requests.length===1,next:requests.length===1?'opaque+/&=':null})
  }
  const history=createProviderHttp(moonshot,usage,admin,fetcher,undefined,at)
  await assert.rejects(history.get('opaque+/&='),{code:'unsupported_cursor'})
  await history.get()
  await assert.rejects(history.get('different'),{code:'unsupported_cursor'})
  await history.get('opaque+/&=')
  await assert.rejects(history.get('opaque+/&='),{code:'unsupported_cursor'})
  const filters={start:String(Date.parse('2026-11-30T16:00:00Z')),end:String(Date.parse('2026-12-01T16:00:00Z')),limit:'1000',granularity:'1d'}
  assert.deepEqual(requests.map(url=>[url.pathname,Object.fromEntries(url.searchParams)]),[
    [usage.path,filters],[usage.path,{...filters,cursor:'opaque+/&='}]
  ])
  const beforeRelease=createProviderHttp(moonshot,bills,{apiKey:admin.apiKey},async input=>{
    const url=new URL(String(input))
    assert.equal(url.origin,'https://api.moonshot.ai')
    assert.deepEqual(Object.fromEntries(url.searchParams),{start:String(Date.parse('2026-11-29T16:00:00Z')),
      end:String(Date.parse('2026-11-30T16:00:00Z')),limit:'2'})
    return Response.json({data:[],has_more:false,next:null})
  },undefined,'2026-12-01T22:59:59.999Z')
  await beforeRelease.get()
  const products=createProviderHttp(moonshot,productBills,admin,async input=>{
    const url=new URL(String(input))
    const {granularity:_,...shared}=filters
    assert.equal(url.origin+url.pathname,'https://api.moonshot.cn'+productBills.path)
    assert.deepEqual(Object.fromEntries(url.searchParams),shared)
    return Response.json({data:[],has_more:false,next:null})
  },undefined,at)
  await products.get()
})

test('account reads reject partial responses, duplicate members and quiet retirement as a zero wallet',async()=>{
  const deepseek=findProvider('deepseek')!, siliconflow=findProvider('siliconflow')!
  function read(provider:typeof deepseek,path:string,response:Response){
    return createProviderHttp(provider,{path,auth:'bearer'},key,async()=>response,undefined,at).get()
  }
  await assert.rejects(read(deepseek,'/models',Response.json({data:[]},{status:206})),{code:'invalid_response'})
  await assert.rejects(read(deepseek,'/user/balance',new Response('{"balance_infos":[],"balance_infos":[]}',{
    headers:{'content-type':'application/json'}
  })),{code:'invalid_response'})
  await assert.rejects(read(siliconflow,'/v1/user/info',Response.json({code:410},{status:410})),{code:'upstream_error',httpStatus:410})
})
