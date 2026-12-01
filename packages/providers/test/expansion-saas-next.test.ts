import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderPage} from '../src/index.ts'

const now='2026-11-12T06:00:00.000Z'
const credentials={apiKey:'example'}
function upstream(url:string,header:string,key:string,payload:unknown):typeof fetch {
  return async (input,init)=>{
    assert.equal(String(input),url)
    assert.equal(init?.method,'GET')
    assert.equal(new Headers(init?.headers).get(header),key)
    return Response.json(payload)
  }
}
const examples=[
  ['cloudconvert','https://api.cloudconvert.com/v2/users/me','authorization','Bearer example',{data:{credits:0}},['0']],
  ['pdfco','https://api.pdf.co/v1/account/credit/balance','x-api-key','example',{remainingCredits:123456},['123456']],
  ['pdfshift','https://api.pdfshift.io/v3/credits/usage','x-api-key','example',{success:true,credits:{used:950,base:800,total:1200,remaining:250}},['950','800','1200','250']],
  ['convertapi','https://v2.convertapi.com/user','authorization','Bearer example',{Active:true,ConversionsTotal:500,ConversionsConsumed:45},['45','500','1']],
  ['bannerbear','https://api.bannerbear.com/v5/account','authorization','Bearer example',
    {uid:'workspace_fixture',quota:{current:391,max:1000,remaining:609},api_key:{scopes:['images:read']}},['391','1000','609']]
] as const
for (const [id,url,header,key,payload,values] of examples) {
  test(id+' reads the account credit report with its documented authorization',async()=>{
    const read=upstream(url,header,key,payload)
    const page=await collectProviderPage(id,credentials,now,undefined,(input,init)=>{
      if(String(input)!==url&&id==='cloudconvert')return Promise.resolve(new Response(null,{status:403}))
      if(String(input)!==url&&id==='pdfshift'){
        const target=new URL(String(input))
        assert.equal(target.origin,'https://api.pdfshift.io')
        assert.ok(['/v3/account','/v3/credits/pricing','/v3/templates','/v3/invoices','/v3/logs'].includes(target.pathname))
        assert.equal(new Headers(init?.headers).get('x-api-key'),key)
        return Promise.resolve(new Response(null,{status:403}))
      }
      if(String(input)!==url&&id==='convertapi')return Promise.resolve(Response.json([]))
      return read(input,init)
    })
    assert.deepEqual(page.observations.map(x=>x.value),values)
    assert.ok(page.observations.every(x=>x.coverage==='account' && !x.currency))
  })
}
test('GitLab.com keeps authorized seat and compute minute evidence on the requested root when GraphQL is denied',async()=>{
  const url='https://gitlab.com/api/v4/namespaces/34'
  const auth={...credentials,organizationId:'34'}
  const response={id:34,full_path:'fixture-group',kind:'group',parent_id:null,seats_in_use:5,max_seats_used:6,billable_members_count:5,
    ci_minutes_usage:{total_minutes_used:450,monthly_minutes_used:400,purchased_minutes_used:50}}
  const mock=(row:unknown):typeof fetch=>async(input,init)=>String(input)==='https://gitlab.com/api/graphql'?
    new Response(null,{status:403}):upstream(url,'authorization','Bearer example',row)(input,init)
  const page=await collectProviderPage('gitlab',auth,now,undefined,mock(response))
  assert.deepEqual(page.observations.map(x=>x.value),['5','6','5','450','400','50'])
  assert.ok(page.observations.every(p=>p.resourceId==='namespace/34'&&p.coverage==='resource'))
  for(const row of [{...response,parent_id:42},{...response,id:35}]){
    await assert.rejects(collectProviderPage('gitlab',auth,now,undefined,mock(row)),{code:'invalid_response'})
  }
})
