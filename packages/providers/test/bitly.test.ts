import assert from 'node:assert/strict'
import test from 'node:test'
import {parseLosslessJson} from '../../plugin-sdk/src/index.ts'
import {bitlyInventory,bitlyPlan,bitlyCurrentFeatures,bitlyFeatureHistory,bitlyDayMetric} from '../bitly/data.ts'
const raw=(v:unknown)=>parseLosslessJson(JSON.stringify(v))
const org='O123',group='G123',scope='organization/O123/group/G123',day='2026-11-30',at='2026-12-01T12:00:00Z'
test('Bitly verifies organization, group and feature scope and the plan calendar',()=>{
 assert.deepEqual(bitlyInventory(raw({organizations:[{guid:org,name:'private',tier:'Premium',is_active:true}]})).map(r=>r.guid),[org])
 assert.throws(()=>bitlyInventory(raw({groups:[{guid:group,organization_guid:'O456',is_active:true}]}),org))
 const plan=bitlyPlan(raw({organization_guid:org,plan_limits:[{name:'qr_codes',count:0,limit:10}]}),org,at)
 assert.deepEqual(plan.map(([k,v,s])=>[k,v,s?.resourceId,s?.resetAt]),[['plan_count','0','organization/O123/plan/qr_codes','2027-01-01T00:00:00.000Z'],['plan_limit','10','organization/O123/plan/qr_codes','2027-01-01T00:00:00.000Z']])
 assert.throws(()=>bitlyPlan(raw({organization_guid:'O456',plan_limits:[]}),org,at))
 assert.throws(()=>bitlyCurrentFeatures(raw({group_guid:'G456',limit_usage:[]}),group,scope,at))
})
test('Bitly reads returned day rows, validates window and preserves explicit zero without manufacturing activity',()=>{
 const r={unit:'day',units:1,unit_reference:day+'T23:59:59Z',data:[{ts:day+'T00:00:00Z',count:0}]}
 const [p]=bitlyDayMetric(raw(r),day,scope,'daily_group_qr_scans',false)
 assert.deepEqual([p?.[1],p?.[2]?.reportedDate,p?.[2]?.resourceId],['0',day,scope])
 assert.deepEqual(bitlyDayMetric(raw({...r,data:[]}),day,scope,'daily_group_qr_scans',false),[])
 for(const v of [{...r,next:'more'},{...r,unit_reference:'2026-11-27T23:59:59Z'},{...r,data:[r.data[0],r.data[0]]},
   {...r,data:[{ts:'2026-11-29T00:00:00Z',count:2}]}])assert.throws(()=>bitlyDayMetric(raw(v),day,scope,'daily_group_qr_scans',false))
 const h={group_guid:group,unit:'day',start_date:day,end_date:'2026-12-01',historical_limit_usage:[{name:'qr_codes',usage:[{count:12,unit_start:day+'T00:00:00+0000'}]}]}
 assert.equal(bitlyFeatureHistory(raw(h),group,scope,day)[0]?.[1],'12')
 assert.throws(()=>bitlyFeatureHistory(raw({...h,group_guid:'G45'}),group,scope,day))
})

import {findProvider} from '../src/index.ts'
import {collectBitlyPage,readBitlyLogin} from '../bitly/adapter.ts'
import {mapCostRecords} from '../src/cost-mapping.ts'
const manifest=findProvider('bitly')!,creds={apiKey:'fixture-bitly-token'}
type Fixture={organizations?:string[],groups?:string[],errors?:Record<string,number>,bodies?:Record<string,unknown>,calls?:string[],date?:string}
function fixture(o:Fixture={}):typeof fetch{return async(input,init)=>{
 const u=new URL(String(input)),p=u.pathname,params=u.searchParams,s=o.date??day
 assert.equal(u.origin,'https://api-ssl.bitly.com');assert.equal(init?.method,'GET')
 assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer '+creds.apiKey);assert.equal(init?.redirect,'manual');assert.equal(init?.body,undefined)
 o.calls?.push(p+u.search)
 if(o.errors?.[p])return new Response(null,{status:o.errors[p],headers:{'retry-after':'120'}})
 if(o.bodies&&Object.hasOwn(o.bodies,p))return Response.json(o.bodies[p])
 if(p==='/v4/user')return Response.json({login:'fixture-login',is_active:true,emails:[{email:'private@example.invalid'}]})
 if(p==='/v4/user/platform_limits')return Response.json({platform_limits:[{endpoint:'/v4/private',methods:[{name:'GET',count:0,limit:100}]}]})
 if(p==='/v4/organizations'){assert.equal(u.search,'');return Response.json({organizations:(o.organizations??['O2','O1']).map(guid=>({guid,name:'private-name',tier:'Premium',is_active:true}))})}
 if(p==='/v4/groups'){
  const parent=params.get('organization_guid');assert.ok(parent);assert.equal(params.size,1)
  return Response.json({groups:(o.groups??(parent==='O1'?['G2','G3','G1']:['G4'])).map(guid=>({guid,organization_guid:parent,name:'private',is_active:false}))})
 }
 const [, ,family,id,...parts]=p.split('/'),suffix=parts.join('/')
 if(suffix==='plan_limits'){assert.equal(family,'organizations');assert.equal(u.search,'');return Response.json({organization_guid:id,plan_limits:[{name:'qr_codes',count:0,limit:50,description:'private-plan'}]})}
 if(suffix==='feature_usage'){assert.equal(family,'groups');assert.equal(u.search,'');return Response.json({group_guid:id,limit_usage:[{name:'qr_codes',count:2}]})}
 if(suffix==='historical_usage'){const end=new Date(Date.parse(s+'T00:00:00Z')+86400000).toISOString().slice(0,10)
  assert.deepEqual(Object.fromEntries(params),{start_date:s,end_date:end,unit:'day'})
  return Response.json({group_guid:id,start_date:s,end_date:end,unit:'day',historical_limit_usage:[{name:'qr_codes',usage:[{unit_start:s,count:0}]}]})
 }
 assert.deepEqual(Object.fromEntries(params),{unit:'day',units:'1',unit_reference:s+'T23:59:59Z'})
 if(suffix==='shorten_counts')return Response.json({unit:'day',units:1,metrics:[{key:s,value:3}]})
 assert.ok(['links/clicks/over_time','engagements/over_time','codes/scans/over_time'].includes(suffix))
 return Response.json({unit:'day',units:1,data:[{ts:s+'T00:00:00Z',count:0}]})
}}
test('Bitly scans every visible organization and group, bounds continuations, and freezes dated reads across midnight',async()=>{
 let cursor:string|undefined
 const pages=[]
 do{
  const calls:string[]=[]
  const page=await collectBitlyPage(manifest,{...creds,organizationId:'O999'},cursor?'2026-12-02T01:00:00Z':at,fixture({calls}),undefined,undefined,cursor)
  pages.push(page);assert.ok(calls.length<=16);assert.equal(page.error,undefined);cursor=page.nextCursor
  assert.ok(pages.length<=3)
 }while(cursor)
 const result=pages.flatMap(p=>p.observations)
 assert.equal(result.filter(p=>p.metricId==='bitly.visible_organizations')[0]?.value,'2')
 assert.deepEqual(result.filter(p=>p.metricId==='bitly.daily_group_qr_scans').map(p=>[p.resourceId,p.reportedDate,p.value]),['O1/group/G1','O1/group/G2','O1/group/G3','O2/group/G4'].map(s=>['organization/'+s,day,'0']))
 assert.equal(result.filter(p=>p.metricId==='bitly.plan_count').length,2)
 assert.deepEqual(pages.map(p=>p.completedResourcePrefixes),[['organization/O1/group/'],[],['organization/O2/group/','organization/']])
 assert.equal(new Set(pages.flatMap(p=>p.resources??[]).map(r=>r.id)).size,6)
 assert.deepEqual(await mapCostRecords('bitly','fixture',result),[])
 assert.ok(!JSON.stringify(pages).includes('private'));assert.ok(!JSON.stringify(pages).includes('O999'))
 const calls:string[]=[];const h=await collectBitlyPage(manifest,creds,at,fixture({calls,organizations:['O1'],groups:['G1'],date:'2024-01-02'}),'2024-01-02')
 assert.equal(h.resources,undefined);assert.ok(h.observations.every(p=>p.reportedDate==='2024-01-02'))
 assert.ok(!calls.some(p=>p.endsWith('plan_limits')||p.endsWith('feature_usage')||p.endsWith('platform_limits')))
 assert.equal(await readBitlyLogin(manifest,creds,fixture()),'fixture-login')
})
test('Bitly revalidates bounded membership, distinguishes absent quota fields and source denial, and requires scope proof for fallback',async()=>{
 const p=await collectBitlyPage(manifest,creds,at,fixture())
 const cur=p.nextCursor!
 for(const options of [{organizations:['O1']},{groups:['G1','G2']}]){
  await assert.rejects(collectBitlyPage(manifest,creds,at,fixture(options),undefined,undefined,cur),{code:'unsupported_cursor'})
 }
 await assert.rejects(collectBitlyPage(manifest,creds,at,fixture(),day,undefined,cur),{code:'unsupported_cursor'})
 await assert.rejects(collectBitlyPage(manifest,creds,at,fixture(),'2026-12-01'),{code:'invalid_timestamp'})
 const orgs='/v4/organizations',fallback={...creds,organizationId:'O1'}
 await assert.rejects(collectBitlyPage(manifest,creds,at,fixture({errors:{[orgs]:403}})),{code:'unauthorized'})
 await assert.rejects(collectBitlyPage(manifest,fallback,at,fixture({errors:{[orgs]:403},bodies:{[orgs+'/O1/plan_limits']:{organization_guid:'O2',plan_limits:[]}}})),{code:'invalid_response'})
 const leg=await collectBitlyPage(manifest,fallback,at,fixture({errors:{[orgs]:403},groups:[]}))
 assert.equal(leg.observations.some(p=>p.metricId==='bitly.visible_organizations'),false)
 assert.deepEqual(leg.completedResourcePrefixes,['organization/O1/group/'])
 assert.ok(leg.observations.some(p=>p.metricId==='bitly.plan_count'))
 const sparse=await collectBitlyPage(manifest,creds,at,fixture({organizations:['O1'],groups:['G1'],
  errors:{'/v4/groups/G1/links/clicks/over_time':403},bodies:{[orgs+'/O1/plan_limits']:{organization_guid:'O1',plan_limits:[{name:'qr_codes',count:0}]}}}))
 assert.ok(sparse.observations.some(p=>p.metricId==='bitly.plan_count'));assert.ok(!sparse.observations.some(p=>p.metricId==='bitly.plan_limit'))
 assert.equal(sparse.sources?.find(s=>s.id.endsWith('bitly-group-clicks'))?.error,'unauthorized');assert.equal(sparse.error,undefined)
 await assert.rejects(collectBitlyPage(manifest,creds,at,fixture({errors:{'/v4/groups/G2/feature_usage':429}}),undefined,undefined,cur),{code:'rate_limited'})
 const none=await collectBitlyPage(manifest,fallback,at,fixture({organizations:[]}))
 assert.ok(none.observations.some(p=>p.metricId==='bitly.visible_organizations'&&p.value==='0'));assert.ok(!none.observations.some(p=>p.metricId==='bitly.plan_count'))
})
test('Bitly clears only complete current feature, tier and API quota families in the verified scope',async()=>{
 const p='/v4/organizations/O1/plan_limits',g='/v4/groups/G1/feature_usage',a='/v4/user/platform_limits'
 const setup={organizations:['O1'],groups:['G1']},empty={bodies:{[p]:{organization_guid:'O1',plan_limits:[]},[g]:{group_guid:'G1',limit_usage:[]},[a]:{platform_limits:[]}}}
 const response=await collectBitlyPage(manifest,creds,at,fixture({...setup,...empty}))
 const scopes=response.refreshResourceMetrics??[]
 assert.deepEqual(scopes.map(r=>[r.resourceId,r.metricIds]),[
  ['organization/O1/tier',['bitly.organization_tier']],['platform',['bitly.platform_count','bitly.platform_limit']],
  ['organization/O1/plan',['bitly.plan_count','bitly.plan_limit']],['organization/O1/group/G1/feature',['bitly.group_feature_count']]])
 assert.ok(scopes.every(r=>r.descendants))
 const denied=await collectBitlyPage(manifest,creds,at,fixture({...setup,errors:{[p]:403,[g]:403,[a]:403}}))
 assert.deepEqual(denied.refreshResourceMetrics?.map(r=>r.resourceId),['organization/O1/tier'])
 const sparse=await collectBitlyPage(manifest,creds,at,fixture({...setup,bodies:{[p]:{organization_guid:'O1',plan_limits:[{name:'first',count:0},{name:'second',count:5,limit:10}]}}}))
 assert.deepEqual(sparse.refreshResourceMetrics?.find(r=>r.resourceId.endsWith('/plan'))?.metricIds,['bitly.plan_count'])
 const h=await collectBitlyPage(manifest,creds,at,fixture({...setup,...empty}),day)
 assert.equal(h.refreshResourceMetrics,undefined)
})
test('Bitly tracks permission of actual dated reports over multiple organizations, including valid empty reports',async()=>{
 const orgs=['O1','O2'],errors:Record<string,number>={}
 for(const org of orgs)errors['/v4/organizations/'+org+'/shorten_counts']=403
 const opts={organizations:orgs,groups:[],errors},first=await collectBitlyPage(manifest,creds,at,fixture(opts),day)
 assert.ok(first.nextCursor)
 await assert.rejects(collectBitlyPage(manifest,creds,at,fixture(opts),day,undefined,first.nextCursor),{code:'unauthorized',httpStatus:403})
 delete errors['/v4/organizations/O1/shorten_counts']
 const sparse={...opts,bodies:{'/v4/organizations/O1/shorten_counts':{unit:'day',units:1,metrics:[]}}}
 const partial=await collectBitlyPage(manifest,creds,at,fixture(sparse),day)
 const end=await collectBitlyPage(manifest,creds,at,fixture(sparse),day,undefined,partial.nextCursor)
 assert.equal(end.error,'unauthorized');assert.equal(end.observations.length,0)
 const success=await collectBitlyPage(manifest,creds,at,fixture({...sparse,organizations:['O1']}),day)
 assert.equal(success.error,undefined);assert.equal(success.sources?.find(s=>s.id.endsWith('bitly-org-shortens'))?.status,'no_data')
 await assert.rejects(readBitlyLogin(manifest,creds,fixture({bodies:{'/v4/user':{success:false,login:'fixture-login'}}})),{code:'invalid_response'})
})
test('Bitly isolates monthly reads spanning a UTC reset on regular, restricted and group sources',async()=>{
 const orgs='/v4/organizations',plan=orgs+'/O1/plan_limits',group='/v4/groups/G1/feature_usage'
 const before='2026-12-31T23:59:59.990Z',after='2027-01-01T00:00:00.010Z',d='2026-12-30'
 for(const which of [plan,group,'fallback']){
  let now=before
  const inner=fixture({organizations:['O1'],groups:['G1'],date:d,errors:which==='fallback'?{[orgs]:403}:{}})
  const transition:typeof fetch=async(input,init)=>{
   const response=await inner(input,init)
   if(new URL(String(input)).pathname===(which==='fallback'?plan:which))now=after
   return response
  }
  const page=await collectBitlyPage(manifest,{...creds,organizationId:'O1'},before,transition,undefined,()=>now)
  const key=which===group?'group_feature_count':'plan_count'
  assert.equal(page.sources?.find(r=>r.id.endsWith(which===group?'bitly-group-features':'bitly-plan'))?.error,'invalid_response')
  assert.equal(page.observations.some(p=>p.metricId==='bitly.'+key),false)
  assert.ok(!page.refreshResourceMetrics?.some(r=>r.metricIds.includes('bitly.'+key)))
  assert.ok(page.observations.some(p=>p.metricId==='bitly.daily_links'&&p.reportedDate===d))
 }
})
