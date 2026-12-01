import assert from 'node:assert/strict'
import test from 'node:test'
import {collectProviderHistory,collectProviderPage,findProvider} from '../src/index.ts'
import {createProviderHttp} from '../../plugin-sdk/src/index.ts'

const now='2026-12-01T08:00:00Z', day='2026-11-30'
const sid='AC'+'a'.repeat(32), child='AC'+'b'.repeat(32)
const cred={accountSid:sid,apiKey:'fixture-token'}
const oauth={billingGroupId:'billing_group_EXAMPLE123',clientId:'fixture-client',clientSecret:'secret-1'}
const total={account_sid:sid,category:'totalprice',price:'0.000000000123',price_unit:'gbp',start_date:day,end_date:day,as_of:'2026-12-01T02:00:00+00:00'}
const sms={...total,category:'sms',count:'9',count_unit:'messages',usage:'14',usage_unit:'segments',price:'3'}
const list=(usage_records:unknown[],i=0,next:string|null=null)=>({usage_records,page:i,page_size:100,next_page_uri:next})
type Read=(url:URL,init:RequestInit)=>unknown
const basic:Read=u=>{
  if(u.pathname.endsWith('/Balance.json'))return {account_sid:sid,balance:'-8.15',currency:'EUR'}
  if(!u.pathname.includes('/Usage/'))return {sid,owner_account_sid:sid,auth_token:'never-emit',friendly_name:'private'}
  return list(u.searchParams.has('Category')?[total]:[total,sms])
}
function run(values:Record<string,string>,read:Read) {
  return collectProviderPage('twilio',values,now,undefined,async(input,init)=>{
    assert.equal(init?.redirect,'manual')
    const value=read(new URL(String(input)),init!)
    return value instanceof Response?value:Response.json(value)
  })
}
test('Twilio uses a verified payer for parent and child totalprice and preserves hierarchical detail separately',async()=>{
  for(const [account,coverage] of [[sid,'account'],[child,'resource']] as const) {
    const page=await run({...cred,accountSid:account},(u,init)=>{
      assert.equal(new Headers(init.headers).get('authorization'),'Basic '+btoa(account+':fixture-token'))
      assert.equal(u.origin,'https://api.twilio.com')
      if(u.pathname.endsWith('/Balance.json'))return {account_sid:account,balance:'-8.15',currency:'EUR'}
      if(!u.pathname.endsWith('/Daily.json'))return {sid:account,owner_account_sid:sid,auth_token:'never-emit'}
      assert.equal(u.searchParams.get('StartDate'),day)
      assert.equal(u.searchParams.get('EndDate'),day)
      assert.equal(u.searchParams.get('IncludeSubaccounts'),u.searchParams.has('Category')?String(account===sid):'true')
      return list((u.searchParams.has('Category')?[total]:[total,sms]).map(x=>({...x,account_sid:account})))
    })
    const pick=(k:string)=>page.observations.find(p=>p.metricId==='twilio.'+k)
    assert.equal(pick('daily_account_usage_cost')?.coverage,coverage)
    assert.equal(pick('daily_account_usage_cost')?.resourceId,'account/'+account)
    assert.equal(pick('daily_account_usage_cost')?.costEvidence?.billingAccountId,sid)
    assert.equal(pick('daily_account_usage_cost')?.value,'0.000000000123')
    assert.equal(pick('daily_reported_usage_cost')?.currency,'GBP')
    assert.equal(pick('daily_category_usage')?.value,'14')
    assert.equal(pick('daily_sms')?.value,'9')
    assert.equal(pick('account_balance')?.value,'-8.15')
    assert.ok(!JSON.stringify(page).includes('never-emit'))
  }
})
test('Twilio rejects crossed accounts, stale or foreign-day totals, missing page evidence and partial HTTP independently',async()=>{
  for(const mode of ['sid','date','stale','206','missing-page','owner','duplicate']) {
    const p=await run(cred,(u,init)=>{
      if(!u.pathname.endsWith('/Daily.json'))return mode==='owner'&& !u.pathname.endsWith('/Balance.json')?{sid:child,owner_account_sid:sid}:basic(u,init)
      if(!u.searchParams.has('Category'))return basic(u,init)
      if(mode==='206')return Response.json(list([total]),{status:206})
      if(mode==='missing-page')return {usage_records:[total]}
      if(mode==='duplicate')return list([total,total])
      return list([{...total,...(mode==='sid'?{account_sid:child}:mode==='date'?{start_date:'2026-11-29'}:mode==='stale'?{as_of:'2026-11-30T12:00:00Z'}:{})}])
    })
    assert.ok(!p.observations.some(x=>x.metricId.endsWith('.daily_account_usage_cost')),mode)
    assert.ok(p.observations.some(x=>x.metricId.endsWith('.account_balance')))
  }
})
const groupRow={productName:'US outbound MMS',productCategory:'us-outbound-mms',startOn:day,endOn:day,usage:{amount:42,unit:'segments'},price:{amount:0,currency:'CHF'}}
const token={token_type:'Bearer',access_token:'fixture.jwt',expires_in:3600}
test('Twilio Billing Group isolates OAuth credentials, returns non-additive native estimates and walks fixed GET pages',async()=>{
  const calls:string[]=[]
  const p=await run(oauth,(u,init)=>{
    calls.push(u.host)
    if(u.host==='oauth.twilio.com'){
      assert.equal(u.pathname,'/v2/token');assert.equal(init.method,'POST')
      assert.equal(new URLSearchParams(String(init.body)).get('client_secret'),oauth.clientSecret)
      return token
    }
    assert.equal(u.origin,'https://billing.twilio.com')
    assert.equal(u.pathname,'/v2/Public/Usage/BillingGroups/billing_group_EXAMPLE123/Records')
    assert.equal(new Headers(init.headers).get('authorization'),'Bearer fixture.jwt')
    if(init.method==='POST') {
      assert.deepEqual(JSON.parse(String(init.body)),{startOn:day,endOn:day,aggregationPeriod:'DAILY',pageSize:100})
      return {updatedOn:day,records:[groupRow],meta:{key:'records',pageSize:100,nextToken:'page2'}}
    }
    assert.equal(init.method,'GET');assert.equal(u.searchParams.get('pageToken'),'page2')
    return {updatedOn:day,records:[{...groupRow,productCategory:'other'}],meta:{key:'records',pageSize:100}}
  })
  assert.deepEqual(calls,['oauth.twilio.com','billing.twilio.com','billing.twilio.com'])
  assert.equal(p.observations.filter(x=>x.metricId.endsWith('.daily_group_product_price')).length,2)
  assert.ok(p.observations.every(x=>x.quality==='estimated'))
  assert.ok(p.observations.find(x=>x.currency==='CHF' && x.value==='0'))
  assert.ok(!p.observations.some(x=>x.costEvidence?.billedCost))
})
test('Twilio validates fixed cursor scope, account/product identities, complete pages and explicit zeros',async()=>{
  for(const mode of ['next','zero','empty','duplicate','url','ambiguous','loop','budget','other-balance']){
    let count=0
    const out=await run(cred,(u,init)=>{
      if(u.pathname.endsWith('/Balance.json') && mode==='other-balance')return {balance:'1',currency:'USD',account_sid:child}
      if(!u.pathname.endsWith('/Daily.json') || u.searchParams.has('Category'))return basic(u,init)
      const i=count++, next=new URL(u)
      next.searchParams.set('Page',String(i+1));next.searchParams.set('PageToken',mode==='loop'?'repeat':'AP'+(i+1)+'=')
      if(mode==='empty')return list([])
      if(mode==='zero')return list([{...total,price:'0'}])
      if(mode==='other-balance')return list([sms])
      if(mode==='ambiguous')next.searchParams.append('StartDate',day)
      const more=i===0||mode==='loop'||mode==='budget'
      const row=i===0?sms:mode==='duplicate'?sms:{...sms,category:'sms-inbound-'+i}
      return list([row],i,more?(mode==='url'?'https://example.invalid/forged':next.pathname+next.search):null)
    })
    const inclusive=out.sources?.find(s=>s.id==='twilio-inclusive-usage')
    if(mode==='empty')assert.equal(inclusive?.status,'no_data')
    else if(mode==='zero')assert.equal(out.observations.find(p=>p.metricId.endsWith('.daily_reported_usage_cost'))?.value,'0')
    else if(mode==='next')assert.equal(out.observations.filter(p=>p.metricId.endsWith('.daily_category_price')).length,2)
    else if(mode==='other-balance')assert.equal(out.sources?.find(s=>s.id==='twilio-balance')?.error,'invalid_response')
    else assert.equal(inclusive?.error,'invalid_response',mode)
    assert.ok(count<=3)
  }
})
test('Twilio group rejects mixed credentials, missing scopes, HTML redirects, stale revisions and incomplete pages',async()=>{
  for(const values of [{accountSid:sid},{apiKey:'fixture'},{...oauth,billingGroupId:'billing_group_a/x'},{...oauth,accountSid:sid},{...cred,clientSecret:'x'},{...oauth,clientId:''}]){
    await assert.rejects(run(values as Record<string,string>,()=>{throw Error('unexpected fetch')}),{code:'invalid_credentials'})
  }
  for(const mode of ['403','429','redirect','206','range','bad-unit','future','stale','revision','duplicate','repeated-token','budget','wrong-day','duplicate-json']){
    let n=0
    await assert.rejects(run(oauth,u=>{
      if(u.origin==='https://oauth.twilio.com')return token
      const i=n++
      if(mode==='403'||mode==='429'||mode==='redirect')return new Response(null,{status:mode==='redirect'?302:Number(mode)})
      const row={...groupRow,productCategory:mode==='duplicate'?'duplicate':'p'+i,
        ...(mode==='bad-unit'?{usage:{amount:5,unit:''}}:mode==='wrong-day'?{endOn:'2026-12-01'}:{})}
      const repeat=['revision','duplicate','repeated-token','budget'].includes(mode)
      const data={updatedOn:mode==='future'?'2027-01-01':mode==='stale'||mode==='revision'&&i?'2026-11-29':day,records:[row],
        meta:{key:'records',pageSize:100,nextToken:repeat?(mode==='repeated-token'?'same':'t'+i):null}}
      if(mode==='duplicate-json')return new Response(JSON.stringify(data).replace('"amount":0','"amount":1,"amount":0'),{headers:{'content-type':'application/json'}})
      return Response.json(data,{status:mode==='206'?206:200,headers:mode==='range'?{'content-range':'items 0-1/*'}:{}})
    }),{code:mode==='403'?'unauthorized':mode==='429'?'rate_limited':mode==='redirect'?'upstream_error':'invalid_response'},mode)
    assert.ok(n<=3)
  }
  const empty=await run(oauth,u=>u.host==='oauth.twilio.com'?token:{updatedOn:day,records:[],meta:{key:'records',pageSize:0}})
  assert.equal(empty.observations.length,0)
  assert.equal(empty.sources?.[0]?.status,'no_data')
})
test('Twilio treats a monetary UsageUnit as exact money and holds conflicting totalprice axes',async()=>{
  const p=await run(cred,(u,init)=>{
    if(!u.pathname.endsWith('/Daily.json'))return basic(u,init)
    return list(u.searchParams.has('Category')?[{...total,usage:'1',usage_unit:'usd'}]:
      [{...total,category:'calleridlookups',usage:'-1.234',usage_unit:'gbp'}])
  })
  const qty=p.observations.find(x=>x.metricId.endsWith('.daily_category_usage'))
  assert.equal(qty?.unit,'money')
  assert.equal(qty?.currency,'GBP')
  assert.equal(qty?.value,'-1.234')
  assert.equal(p.sources?.find(s=>s.id==='twilio-account-usage')?.error,'invalid_response')
})
test('Twilio history uses the requested closed day and checks freshness against the actual receipt',async()=>{
  const historical='2026-02-28',seen:string[]=[]
  const result=await collectProviderHistory('twilio',cred,historical,now,async input=>{
    const u=new URL(String(input));seen.push(u.pathname)
    if(!u.pathname.endsWith('/Daily.json'))return Response.json({sid,owner_account_sid:sid})
    assert.equal(u.searchParams.get('StartDate'),historical)
    assert.equal(u.searchParams.get('EndDate'),historical)
    return Response.json(list([{...total,start_date:historical,end_date:historical}]))
  })
  assert.ok(seen.every(path=>!path.endsWith('/Balance.json')))
  const charge=result.observations.find(p=>p.metricId.endsWith('.daily_account_usage_cost'))!
  assert.equal(charge.periodStart,'2026-02-28T00:00:00.000Z')
  assert.equal(charge.periodEnd,'2026-03-01T00:00:00.000Z')
  assert.equal(charge.providerUpdatedAt,'2026-12-01T02:00:00.000Z')
  const group=await collectProviderHistory('twilio',oauth,historical,now,async(input,init)=>{
    if(new URL(String(input)).origin==='https://oauth.twilio.com')return Response.json(token)
    assert.equal(JSON.parse(String(init?.body)).startOn,historical)
    return Response.json({updatedOn:day,records:[{...groupRow,startOn:historical,endOn:historical}],meta:{key:'records',pageSize:1}})
  })
  assert.equal(group.observations.find(p=>p.metricId.endsWith('.daily_group_product_price'))?.periodStart,charge.periodStart)
})
test('Twilio independently reports denied hierarchy and prevents arbitrary billing routes before HTTP',async()=>{
  const p=await run(cred,(u,init)=>u.pathname.endsWith(sid+'.json')?new Response(null,{status:403}):basic(u,init))
  assert.equal(p.sources?.find(s=>s.id==='twilio-account-usage')?.error,'unauthorized')
  assert.ok(p.observations.find(x=>x.metricId==='twilio.daily_reported_usage_cost'))
  assert.ok(!p.observations.some(x=>x.metricId==='twilio.daily_account_usage_cost'))
  const noRequest=async()=>{throw Error('unexpected network call')}
  const m=findProvider('twilio')!
  for(const endpoint of [
    {path:'/v2/Public/Usage/BillingGroups/{billingGroupId}/Records',origin:'https://oauth.twilio.com',auth:'twilio'},
    {path:'/2010-04-01/Accounts/{accountSid}/Messages.json',auth:'twilio'},
    {path:'/v2/Public/Usage/BillingGroups/{billingGroupId}/Records',auth:'bearer'}
  ] as const)assert.throws(()=>createProviderHttp(m,endpoint,cred,noRequest,1,now),{code:'invalid_manifest'})
})
test('Twilio treats native SID hexadecimal letter case as the same payer',async()=>{
  const upper=sid.toUpperCase()
  const requests:URL[]=[]
  const result=await run({...cred,accountSid:upper},(u,init)=>{
    requests.push(u)
    if(u.pathname.endsWith(upper+'.json'))return {sid:upper,owner_account_sid:sid}
    return basic(u,init)
  })
  assert.equal(requests.find(u=>u.searchParams.has('Category'))?.searchParams.get('IncludeSubaccounts'),'true')
  assert.equal(result.observations.find(p=>p.metricId.endsWith('.daily_account_usage_cost'))?.resourceId,'account/'+sid)
  assert.ok(result.observations.find(p=>p.metricId.endsWith('.account_balance')))
})
test('Twilio preserves punctuation in official Product Catalog keys as one display resource segment',async()=>{
  const keys=['numbers-&-senders','pstn-outbound-virgin-islands,-british','programmable-browser/app-calling']
  const p=await run(oauth,u=>u.host==='oauth.twilio.com'?token:{updatedOn:day,
    records:keys.map(productCategory=>({...groupRow,productCategory})),meta:{key:'records',pageSize:keys.length}})
  assert.deepEqual(p.observations.filter(x=>x.metricId.endsWith('.daily_group_product_price')).map(x=>x.resourceId),
    keys.map(k=>'billing-group/'+oauth.billingGroupId+'/product/'+encodeURIComponent(k)))
})
test('Twilio rejects success-with-error, partial, truncated and competing continuation hints in all financial surfaces',async()=>{
  for(const hint of [{error:'upstream failed'},{partial:true},{is_truncated:true},{has_more:true},{hasNextPage:true},{total_pages:9},{next_page:'incomplete'},{isComplete:false},{success:false}]){
    for(const part of ['balance','account','envelope','row']){
      const p=await run(cred,(u,init)=>{
        const payload=basic(u,init) as Record<string,unknown>
        if(part==='balance' && u.pathname.endsWith('/Balance.json') || part==='account' && u.pathname.endsWith(sid+'.json'))return {...payload,...hint}
        if(u.pathname.endsWith('/Daily.json') && u.searchParams.has('Category')){
          if(part==='envelope')return {...payload,...hint}
          if(part==='row')return list([{...total,...hint}])
        }
        return payload
      })
      const source=part==='balance'?'twilio-balance':'twilio-account-usage'
      assert.equal(p.sources?.find(s=>s.id===source)?.error,'invalid_response',part+JSON.stringify(hint))
    }
    for(const part of ['auth','envelope','meta','row','price','usage']){
      await assert.rejects(run(oauth,u=>{
        if(u.host==='oauth.twilio.com')return part==='auth'?{...token,...hint}:token
        return {...(part==='envelope'?hint:{}),updatedOn:day,records:[{...groupRow,...(part==='row'?hint:{}),
          ...(part==='price'?{price:{...groupRow.price,...hint}}:part==='usage'?{usage:{...groupRow.usage,...hint}}:{})}],
          meta:{key:'records',pageSize:1,...(part==='meta'?hint:{})}}
      }),{code:'invalid_response'},part+JSON.stringify(hint))
    }
  }
})
test('Twilio accepts a Billing Group update on the UTC receipt date and keeps stale or undated inclusive usage incomplete',async()=>{
  const group=await run(oauth,u=>u.host==='oauth.twilio.com'?token:{updatedOn:'2026-12-01',records:[groupRow],meta:{key:'records',pageSize:1}})
  assert.equal(group.observations.find(p=>p.metricId.endsWith('.daily_group_product_price'))?.value,'0')
  for(const as_of of [null,'2026-11-30T23:59:59Z']) {
    const p=await run(cred,(u,init)=>u.pathname.endsWith('/Daily.json')&&!u.searchParams.has('Category')?
      list([{...total,as_of},{...sms,as_of}]):basic(u,init))
    const details=p.observations.filter(x=>['daily_sms','daily_category_count','daily_category_usage','daily_category_price','daily_reported_usage_cost']
      .some(key=>x.metricId==='twilio.'+key))
    assert.ok(details.length>0)
    assert.ok(details.every(x=>x.completeness==='unknown'))
    assert.ok(p.observations.some(x=>x.metricId==='twilio.daily_account_usage_cost' && x.completeness==='complete'))
  }
})
test('Twilio Billing Group checks each optional native asOf snapshot date against updatedOn, the receipt and all pages',async()=>{
  for(const [label,first,second] of [
    ['valid','2026-12-01','2026-12-01'],['omitted',undefined,undefined],['future','2026-12-02','2026-12-02'],
    ['stale','2026-11-29','2026-11-29'],['invalid','2026-11-31','2026-11-31'],['mixed','2026-11-30','2026-12-01'],
    ['missing-on-page','2026-12-01',undefined],['appears-on-page',undefined,'2026-12-01'],['null',null,null]
  ]) {
    let page=0
    const request=run(oauth,u=>{
      if(u.host==='oauth.twilio.com')return token
      const i=page++
      return {updatedOn:day,asOf:i===0?first:second,records:[{...groupRow,productCategory:'p'+i}],
        meta:{key:'records',pageSize:100,nextToken:i===0?'t2':null}}
    })
    if(label==='valid'||label==='omitted')assert.equal((await request).observations.length,4)
    else await assert.rejects(request,{code:'invalid_response'},String(label))
  }
})
