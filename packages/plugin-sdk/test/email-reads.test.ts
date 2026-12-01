import assert from 'node:assert/strict'
import test from 'node:test'
import {createProviderHttp} from '../src/index.ts'
import {findProvider} from '../../providers/src/catalog.ts'

const at='2026-12-01T10:00:00.000Z'
const forbidden:typeof fetch=async()=>assert.fail('an unsupported request reached the network')

test('email provider credentials are restricted to reviewed GET endpoints and credential types',async()=>{
  const resend=findProvider('resend')!,brevo=findProvider('brevo')!,postmark=findProvider('postmark')!
  const key={apiKey:'fixture'}
  for (const [manifest,endpoint,credentials] of [
    [resend,{auth:'bearer',path:'/api-keys'},key],
    [resend,{auth:'bearer',path:'/usage',emptyPost:true},key],
    [resend,{auth:'bearer',path:'/emails/metrics?start_date=2026-11-30',resendRead:'account'},key],
    [brevo,{auth:'bearer',path:'/v3/corporate/masterAccount'},key],
    [brevo,{auth:'brevo',path:'/v3/smtp/statistics/reports?limit=2&startDate=2026-12-01&endDate=2026-12-01'},key],
    [postmark,{auth:'postmark-account',path:'/servers?count=1&offset=0',origin:'https://elsewhere.test'},{accountToken:'fixture'}]
  ] as const) {
    assert.throws(()=>createProviderHttp(manifest,endpoint,credentials,forbidden,undefined,at),{code:'invalid_manifest'})
  }
  const metric=createProviderHttp(resend,{path:'/emails/metrics',auth:'bearer',resendRead:'domain'},key,async(input,init)=>{
    const url=new URL(String(input))
    assert.equal(url.origin+url.pathname,'https://api.resend.com/emails/metrics')
    assert.deepEqual(Object.fromEntries(url.searchParams),{start_date:'2026-11-30',end_date:'2026-11-30',timezone:'UTC',
      granularity:'daily',dimensions:'period,domain'})
    assert.equal(init?.method,'GET')
    assert.equal(init?.redirect,'manual')
    return Response.json({})
  },undefined,at)
  assert.deepEqual(await metric.get(),{})
  await assert.rejects(metric.get(),{code:'unsupported_cursor'})
})
