import type { ProviderDefinition, ProviderMetric } from '../../src/provider-registration.ts'
import { linodeRequestBudget } from '../../linode/adapter.ts'
import { vultrRequestBudget } from '../../vultr/adapter.ts'
import { leasewebInvoiceDocs, leasewebRequestBudget } from '../../leaseweb/adapter.ts'

const apiToken = {category:'cloud',auth:'api_token'} as const
export const civoQuotaFields = [
  ['instance_count','instances','count'], ['cpu_core','cpu_cores','cores'],
  ['ram_mb','memory_mb','units'], ['disk_gb','disk_gb','units'],
  ['disk_volume_count','volumes','count'], ['disk_snapshot_count','snapshots','count'],
  ['public_ip_address','public_ip_addresses','count']
] as const
const civoQuotaMetrics = civoQuotaFields.flatMap(([,key,unit]): ProviderMetric[] => [
  [key + '_used',unit,'gauge'],[key + '_limit',unit,'limit']
])

const vultrInvoices = 'https://docs.vultr.com/platform/billing/view-payment-history'
const vultrBandwidth = 'https://docs.vultr.com/platform/billing/view-bandwidth-usage'
const linodeInvoices = 'https://techdocs.akamai.com/linode-api/reference/get-invoices'
const linodeTransfer = {grain:'monthly',aggregation:'last',sourceDocsUrl:'https://techdocs.akamai.com/linode-api/reference/get-transfer'} as const
const upcloudBilling = 'https://developers.upcloud.com/api/1.3/account#get-monthly-billing-summary-with-resource-details'
const upcloudNetwork = 'https://developers.upcloud.com/api/1.3/account#get-current-network-usage'
const upcloudNetworkMonth = {grain:'monthly',aggregation:'last',sourceDocsUrl:upcloudNetwork} as const
const hostingerBilling = 'https://developers.hostinger.com/openapi/openapi.json'
const invoiceBasis = {grain:'instant',scope:'resource',aggregation:'last'} as const
const monthlyCost = {grain:'monthly',scope:'account',semantic:'money',aggregation:'sum',history:true} as const

export const cloudDefinitions = [
  {
    ...apiToken,id:'vultr',name:'Vultr',origin:'https://api.vultr.com',docsUrl:vultrInvoices,
    auth:'api_key',risk:'broad',scopes:['Manage Billing'],capabilities:['balance','cost','usage','quota'],maxRequests:vultrRequestBudget,
    metrics:[
      ['account_balance','money','balance'],['pending_charges','money','gauge'],['invoice_total','money','cost'],
      ['current_month_inbound_gb','units','period_total'],['current_month_outbound_gb','units','period_total'],
      ['instance_bandwidth_credits_gb','units','limit'],['free_bandwidth_credits_gb','units','limit'],['purchased_bandwidth_credits_gb','units','limit']
    ],
    metadata:{
      invoice_total:{...invoiceBasis,sourceDocsUrl:vultrInvoices},
      current_month_inbound_gb:{grain:'monthly',aggregation:'last',sourceDocsUrl:vultrBandwidth},
      current_month_outbound_gb:{grain:'monthly',aggregation:'last',sourceDocsUrl:vultrBandwidth},
      instance_bandwidth_credits_gb:{sourceDocsUrl:vultrBandwidth},
      free_bandwidth_credits_gb:{sourceDocsUrl:vultrBandwidth},
      purchased_bandwidth_credits_gb:{sourceDocsUrl:vultrBandwidth}
    }
  },
  {
    ...apiToken,id:'linode',name:'Akamai Linode',origin:'https://api.linode.com',
    docsUrl:'https://techdocs.akamai.com/linode-api/reference/get-account',
    risk:'read_only',scopes:['account:read_only','view_account','list_billing_invoices'],
    capabilities:['balance','cost','usage','quota'],maxRequests:linodeRequestBudget,
    metrics:[
      ['account_balance','money','balance'],['current_invoice_estimate','money','gauge'],
      ['invoice_total','money','cost'],['invoice_subtotal','money','gauge'],['invoice_tax','money','gauge'],
      ['monthly_transfer_used_gb','units','gauge'],['monthly_transfer_quota_gb','units','limit'],['monthly_transfer_billable_gb','units','gauge']
    ],
    metadata:{
      invoice_total:{...invoiceBasis,sourceDocsUrl:linodeInvoices},
      invoice_subtotal:{...invoiceBasis,sourceDocsUrl:linodeInvoices},
      invoice_tax:{...invoiceBasis,sourceDocsUrl:linodeInvoices},
      monthly_transfer_used_gb:linodeTransfer,
      monthly_transfer_quota_gb:linodeTransfer,
      monthly_transfer_billable_gb:linodeTransfer
    }
  },
  {
    ...apiToken,id:'upcloud',name:'UpCloud',origin:'https://api.upcloud.com',docsUrl:upcloudBilling,
    risk:'broad',scopes:['Read billing details'],capabilities:['cost','usage','quota'],maxRequests:3,history:'month',resources:true,
    metrics:[
      ['current_month_usage_cost','money','cost'],['monthly_usage_cost','money','cost'],
      ['monthly_resource_usage_cost','money','cost'],['monthly_resource_usage_seconds','seconds','period_total'],
      ['current_month_network_usage_bytes','bytes','gauge'],['accumulated_network_quota_bytes','bytes','limit'],
      ['projected_monthly_network_quota_bytes','bytes','limit'],['network_quota_hourly_increase_bytes','bytes','gauge']
    ],
    metadata:{
      current_month_usage_cost:{grain:'monthly',aggregation:'last',sourceDocsUrl:upcloudBilling},
      monthly_usage_cost:{...monthlyCost,sourceDocsUrl:upcloudBilling},
      monthly_resource_usage_cost:{...monthlyCost,scope:'resource',aggregation:'last',sourceDocsUrl:upcloudBilling},
      monthly_resource_usage_seconds:{grain:'monthly',scope:'resource',aggregation:'last',history:true,sourceDocsUrl:upcloudBilling},
      current_month_network_usage_bytes:upcloudNetworkMonth,
      accumulated_network_quota_bytes:upcloudNetworkMonth,
      projected_monthly_network_quota_bytes:upcloudNetworkMonth,
      network_quota_hourly_increase_bytes:{sourceDocsUrl:upcloudNetwork}
    }
  },
  {
    ...apiToken,id:'leaseweb',name:'Leaseweb',origin:'https://api.leaseweb.com',docsUrl:leasewebInvoiceDocs,
    auth:'api_key',risk:'read_only',scopes:['GET'],capabilities:['cost'],history:'month',maxRequests:leasewebRequestBudget,
    metrics:[['monthly_invoice_total','money','cost'],['monthly_invoice_subtotal','money','gauge'],['monthly_invoice_tax','money','gauge'],
      ['invoice_total','money','cost'],['invoice_subtotal','money','gauge'],['invoice_tax','money','gauge'],['invoice_open_amount','money','gauge']],
    metadata:{
      monthly_invoice_total:monthlyCost,
      monthly_invoice_subtotal:monthlyCost,
      monthly_invoice_tax:monthlyCost,
      invoice_total:{...invoiceBasis,history:true},
      invoice_subtotal:{...invoiceBasis,history:true,semantic:'money'},
      invoice_tax:{...invoiceBasis,history:true,semantic:'money'},
      invoice_open_amount:{...invoiceBasis,semantic:'money'}
    }
  },
  {
    ...apiToken,id:'civo',name:'Civo',origin:'https://api.civo.com',docsUrl:'https://www.civo.com/api/quota',
    auth:'api_key',risk:'broad',capabilities:['usage','quota'],metrics:civoQuotaMetrics
  },
  {
    ...apiToken,id:'hostinger',name:'Hostinger',origin:'https://developers.hostinger.com',docsUrl:hostingerBilling,
    risk:'broad',capabilities:['subscription','usage'],resources:true,
    metrics:[['active_subscriptions','count','gauge'],['scheduled_renewal_price','money','gauge']],
    metadata:{scheduled_renewal_price:{grain:'instant',scope:'resource',aggregation:'last'}}
  }
] satisfies readonly ProviderDefinition[]
