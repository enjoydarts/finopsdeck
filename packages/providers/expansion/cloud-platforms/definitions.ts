import { northflankCategoryCostKeys, northflankCreditDocs, northflankInvoiceDocs, northflankQuantityFields, northflankRequestBudget, northflankUsageDocs } from '../../northflank/adapter.ts'
import { herokuCreditDocs, herokuInvoiceDocs, herokuPagesPerReport } from '../../heroku/adapter.ts'
import type { ProviderDefinition } from '../../src/provider-registration.ts'

const apiKey = {id:'apiKey',labelKey:'apiKey',kind:'secret',required:true} as const
const cloudToken = {category:'cloud',auth:'api_token'} as const
const daily = {grain:'daily',scope:'account',aggregation:'sum',history:true} as const
const invoice = {grain:'monthly',scope:'resource',aggregation:'none',semantic:'money',sourceDocsUrl:herokuInvoiceDocs} as const
const credit = {grain:'instant',scope:'resource',aggregation:'last',semantic:'money',sourceDocsUrl:herokuCreditDocs} as const

export const platformCloudDefinitions = [
  {
    ...cloudToken,id:'heroku',name:'Heroku',origin:'https://api.heroku.com',
    docsUrl:'https://devcenter.heroku.com/articles/platform-api-reference#invoice-list',risk:'broad',scopes:['global'],
    capabilities:['cost','balance'],maxRequests:2 * herokuPagesPerReport,fields:[apiKey],
    metrics:[['invoice_total','money','cost'],['invoice_charges','money','gauge'],['invoice_credits','money','gauge'],
      ['credit_grant_amount','money','gauge'],['credit_grant_balance','money','balance']],
    metadata:{invoice_total:invoice,invoice_charges:invoice,invoice_credits:invoice,credit_grant_amount:credit,credit_grant_balance:credit}
  },
  {
    ...cloudToken,id:'northflank',name:'Northflank',origin:'https://api.northflank.com',
    docsUrl:'https://northflank.com/docs/v1/api/billing-api',risk:'read_only',scopes:['Organisation > Admin > Billing > Read'],
    capabilities:['balance','cost','usage'],history:'day',maxRequests:northflankRequestBudget,
    metrics:[
      ['available_credit','money','balance'],['pending_credit','money','gauge'],['customer_balance_adjustment','money','gauge'],
      ['available_grant_credit','money','gauge'],['pending_grant_credit','money','gauge'],
      ['daily_cost','money','cost'],['team_daily_cost','money','gauge'],['invoice_total','money','gauge'],
      ...northflankCategoryCostKeys.map(key=>[key,'money','gauge'] as const),
      ...northflankQuantityFields.map(([,key,unit])=>[key,unit,'period_total'] as const)
    ],
    metadata:{
      ...Object.fromEntries(['available_credit','pending_credit','customer_balance_adjustment','available_grant_credit','pending_grant_credit']
        .map(key=>[key,{semantic:'money',sourceDocsUrl:northflankCreditDocs}])),
      ...Object.fromEntries(northflankCategoryCostKeys.map(key=>[key,{...daily,
        scope:key.startsWith('paas_') ? 'unknown' : 'account',aggregation:'none',semantic:'money',sourceDocsUrl:northflankUsageDocs}])),
      ...Object.fromEntries(northflankQuantityFields.map(([,key])=>[key,{...daily,
        ...(key.startsWith('paas_') ? {scope:'unknown',aggregation:'none'} : {}),sourceDocsUrl:northflankUsageDocs}])),
      daily_cost:{...daily,sourceDocsUrl:northflankUsageDocs},
      team_daily_cost:{...daily,scope:'resource',aggregation:'none',semantic:'money',sourceDocsUrl:northflankUsageDocs},
      invoice_total:{grain:'unknown',scope:'resource',aggregation:'none',semantic:'money',sourceDocsUrl:northflankInvoiceDocs}
    }
  },
  {
    ...cloudToken,id:'matmul_cloud',name:'MatMul Cloud',origin:'https://api.matmul.cloud',
    docsUrl:'https://matmul.cloud/docs/api#billing',auth:'api_key',risk:'broad',scopes:['Owner'],
    capabilities:['balance','usage','quota'],
    metrics:[
      ['credit_balance','money','balance'],['spent_last_24h','money','gauge'],['purchased_last_24h','money','gauge'],
      ['daily_spend_limit','money','limit'],['instance_limit','count','limit']
    ]
  },
  {
    ...cloudToken,id:'aircloud',name:'Aircloud',origin:'https://plane.aircloud.dev',
    docsUrl:'https://docs.aircloud.dev/account/billing',auth:'api_key',risk:'broad',scopes:['Finance'],
    capabilities:['balance','cost','usage'],history:'day',maxRequests:2,
    fields:[apiKey,{id:'billingAccountUuid',labelKey:'billingAccountUuid',kind:'text',required:true}],
    metrics:[
      ['available_balance','money','balance'],['ledger_balance','money','balance'],['unposted_usage_cost','money','gauge'],
      ['daily_cost','money','cost'],['daily_billable_seconds','seconds','period_total']
    ],
    metadata:{daily_cost:daily,daily_billable_seconds:daily}
  },
  {
    ...cloudToken,id:'getblock',name:'GetBlock',origin:'https://public-api.getblock.io',
    docsUrl:'https://docs.getblock.dev/platform-api/api-reference/get-balance/',auth:'api_key',risk:'broad',
    capabilities:['balance','usage'],
    metrics:[
      ['prepaid_balance','money','balance'],['compute_units_remaining','units','gauge'],
      ['plan_compute_units_remaining','units','gauge'],['extra_compute_units_remaining','units','gauge']
    ]
  },
  {
    ...cloudToken,id:'hanzo',name:'Hanzo',origin:'https://api.hanzo.ai',
    docsUrl:'https://docs.hanzo.ai/docs/openapi/billing/get-billing-balance/',auth:'api_key',risk:'broad',capabilities:['balance'],
    metrics:[
      ['available_balance','money','balance'],['ledger_balance','money','balance'],['cash_balance','money','balance'],
      ['promotional_credit','money','balance'],['credit_line_remaining','money','gauge'],['amount_due','money','gauge']
    ]
  }
] satisfies readonly ProviderDefinition[]
