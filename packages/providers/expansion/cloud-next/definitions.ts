import type { ProviderDefinition, ProviderMetric } from '../../src/provider-registration.ts'

const cloudToken = {category:'cloud',auth:'api_token'} as const
const runpodBilling = 'https://docs.runpod.io/api-reference-v2/billing/get-aggregated-billing-history'
const runpodLimits = {scope:'account',grain:'instant',aggregation:'last',sourceDocsUrl:'https://docs.runpod.io/api-reference-v2/account/get-account-limits'} as const
const runpodBalance = 'https://docs.runpod.io/api-reference-v2/billing/get-the-account-balance'
const invoiceDocs = 'https://api.ionos.com/docs/billing/v3/#operation/invoicesFindByPeriod'
const dailyAccount = {grain:'daily',scope:'account',history:true} as const

const runpodBillingDocs = 'https://docs.runpod.io/api-reference-v2/billing/'
export const runpodAmounts = [
  ['podGpuAmount','daily_pod_gpu_cost'],
  ['podCpuAmount','daily_pod_cpu_cost'],
  ['podDiskAmount','daily_pod_disk_cost'],
  ['serverlessGpuAmount','daily_serverless_gpu_cost'],
  ['serverlessCpuAmount','daily_serverless_cpu_cost'],
  ['serverlessDiskAmount','daily_serverless_disk_cost'],
  ['storageStandardAmount','daily_standard_storage_cost'],
  ['storageHighPerformanceAmount','daily_high_performance_storage_cost'],
  ['endpointAmount','daily_public_endpoint_cost'],
  ['clusterGpuAmount','daily_cluster_gpu_cost'],
  ['clusterDiskAmount','daily_cluster_disk_cost'],
  ['clusterNetworkingAmount','daily_cluster_network_cost']
] as const

export const runpodResources = [
  {route:'pods',prefix:'pod',id:'podId',count:'uniquePodCount',metric:'daily_pod_resource_cost',docs:runpodBillingDocs + 'get-pod-billing-history'},
  {route:'serverless',prefix:'serverless',id:'serverlessId',count:'uniqueServerlessCount',metric:'daily_serverless_resource_cost',docs:runpodBillingDocs + 'get-serverless-billing-history'},
  {route:'network-volumes',prefix:'network-volume',id:'networkVolumeId',count:'uniqueNetworkVolumeCount',metric:'daily_network_volume_resource_cost',docs:runpodBillingDocs + 'get-network-volume-billing-history'},
  {route:'clusters',prefix:'cluster',id:'clusterId',count:'uniqueClusterCount',metric:'daily_cluster_resource_cost',docs:runpodBillingDocs + 'get-cluster-billing-history'}
] as const

export const wasabiMetrics = [
  ['RawStorageSizeBytes','daily_stored_bytes','bytes','gauge'],
  ['PaddedStorageSizeBytes','daily_padded_storage_bytes','bytes','gauge'],
  ['DeletedStorageSizeBytes','daily_deleted_storage_bytes','bytes','gauge'],
  ['UploadBytes','daily_upload_bytes','bytes','period_total'],
  ['DownloadBytes','daily_download_bytes','bytes','period_total'],
  ['NumAPICalls','daily_api_requests','requests','period_total']
] as const

export const atlasBalanceFields = [
  ['available','available_balance'],['cash','cash_balance'],['bonus','bonus_balance'],
  ['subscription_bonus','subscription_bonus_balance'],['frozen','frozen_balance']
] as const

export const nextCloudDefinitions = [
  {
    ...cloudToken,id:'vast_ai',name:'Vast.ai',origin:'https://console.vast.ai',
    docsUrl:'https://docs.vast.ai/api-reference/accounts/show-user',auth:'api_key',risk:'read_only',
    scopes:['user_read'],capabilities:['balance'],metrics:[['credit_balance','money','balance']]
  },
  {
    ...cloudToken,id:'runpod',name:'Runpod',origin:'https://api.runpod.io',docsUrl:runpodBilling,
    auth:'api_key',risk:'read_only',scopes:['billing:read','account:read (optional)'],capabilities:['balance','cost','quota'],resources:true,maxRequests:7,history:'day',
    metrics:[
      ['account_balance','money','balance'],
      ['daily_cost','money','cost'],
      ...runpodAmounts.map(([,key]): ProviderMetric => [key,'money','gauge']),
      ['daily_serverless_fee','money','gauge'],
      ['current_spend_rate','money_per_hour','gauge'],['spend_rate_limit','money_per_hour','limit'],['serverless_worker_limit','count','limit'],
      ...runpodResources.map(({metric}):ProviderMetric => [metric,'money','gauge'])
    ],
    metadata:{
      account_balance:{scope:'account',grain:'instant',sourceDocsUrl:runpodBalance},
      daily_cost:{...dailyAccount,aggregation:'sum'},
      ...Object.fromEntries(runpodAmounts.map(([,key]) => [key,{...dailyAccount,semantic:'money',aggregation:'none'}])),
      daily_serverless_fee:{grain:'daily',scope:'account',semantic:'money',aggregation:'none',history:false},
      current_spend_rate:runpodLimits,spend_rate_limit:runpodLimits,serverless_worker_limit:runpodLimits,
      ...Object.fromEntries(runpodResources.map(({metric,docs}) => [metric,{...dailyAccount,scope:'resource',semantic:'money',aggregation:'none',sourceDocsUrl:docs}]))
    }
  },
  {
    ...cloudToken,id:'hyperstack',name:'Hyperstack',origin:'https://infrahub-api.nexgencloud.com',
    docsUrl:'https://docs.hyperstack.cloud/docs/api-reference/get-last-day-cost/',
    auth:'api_key',risk:'broad',scopes:['billing:view','billing:credit-view'],capabilities:['cost','usage','balance'],
    maxRequests:4,resources:true,
    metrics:[
      ['previous_day_cost','money','cost'],['previous_day_vm_cost','money','gauge'],
      ['previous_day_volume_cost','money','gauge'],['previous_day_cluster_cost','money','gauge'],
      ['active_resource_uptime','minutes','counter'],['active_resource_total_cost','money','gauge'],
      ['active_resource_rate','money_per_minute','gauge'],['inactive_resource_uptime','minutes','counter'],
      ['inactive_resource_total_cost','money','gauge'],['credit_balance','money','balance'],['credit_threshold','money','gauge']
    ],
    metadata:{
      ...Object.fromEntries(['previous_day_cost','previous_day_vm_cost','previous_day_volume_cost','previous_day_cluster_cost']
        .map(key => [key,{scope:'account',grain:'daily',semantic:'money',aggregation:'last',
          sourceDocsUrl:'https://docs.hyperstack.cloud/docs/api-reference/get-last-day-cost/'}])),
      ...Object.fromEntries(['active_resource_uptime','active_resource_total_cost','active_resource_rate',
        'inactive_resource_uptime','inactive_resource_total_cost'].map(key => [key,{scope:'resource',grain:'instant',
          aggregation:'last',sourceDocsUrl:'https://docs.hyperstack.cloud/docs/api-reference/get-usage/'}])),
      ...Object.fromEntries(['credit_balance','credit_threshold'].map(key => [key,{scope:'account',grain:'instant',
        semantic:'money',aggregation:'last',sourceDocsUrl:'https://docs.hyperstack.cloud/docs/api-reference/get-user-credit/'}]))
    }
  },
  {
    ...cloudToken,id:'ionos_cloud',name:'IONOS Cloud',origin:'https://api.ionos.com',docsUrl:invoiceDocs,
    risk:'broad',scopes:['Contract Owner or Contract Admin with invoice access'],capabilities:['cost','usage'],
    history:'month',metrics:[['monthly_invoice_total','money','cost'],['invoice_total','money','cost'],
      ['invoice_meter_amount','money','gauge'],['invoice_meter_quantity','units','period_total'],
      ['invoice_datacenter_rebate','money','gauge']],
    metadata:{
      monthly_invoice_total:{grain:'monthly',scope:'account',aggregation:'sum',history:true},
      invoice_total:{grain:'monthly',scope:'resource',aggregation:'none',history:true},
      invoice_meter_amount:{grain:'monthly',scope:'resource',semantic:'money',aggregation:'none',history:true},
      invoice_meter_quantity:{grain:'monthly',scope:'resource',aggregation:'none',history:true},
      invoice_datacenter_rebate:{grain:'monthly',scope:'resource',semantic:'money',aggregation:'none',history:true}
    }
  },
  {
    ...cloudToken,id:'compute_network',name:'Compute Network',origin:'https://api.compute.tech',
    docsUrl:'https://docs.compute.tech/api#balance',auth:'api_key',risk:'broad',capabilities:['balance','usage'],
    metrics:[
      ['usd_balance','money','balance'],['remaining_credits','credits','gauge'],
      ['deposited_credits','credits','counter'],['spent_credits','credits','counter']
    ]
  },
  {
    ...cloudToken,id:'wasabi',name:'Wasabi',origin:'https://stats.wasabisys.com',
    docsUrl:'https://docs.wasabi.com/apidocs/stats-api-get-v1standalone-utilizations',auth:'api_key',risk:'broad',
    scopes:['WasabiAccountStatsAccess'],capabilities:['usage'],history:'day',
    fields:[
      {id:'accessKeyId',labelKey:'accessKeyId',kind:'text',required:true},
      {id:'secretAccessKey',labelKey:'secretAccessKey',kind:'secret',required:true}
    ],
    metrics:wasabiMetrics.map(([,key,unit,kind]): ProviderMetric => [key,unit,kind]),
    metadata:Object.fromEntries(wasabiMetrics.map(([,key,,kind]) => [key,{...dailyAccount,aggregation:kind === 'gauge' ? 'last' : 'sum'}]))
  },
  {
    ...cloudToken,id:'atlas_cloud',name:'Atlas Cloud',origin:'https://api.atlascloud.ai',
    docsUrl:'https://www.atlascloud.ai/docs/public-api',auth:'api_key',risk:'broad',
    scopes:['Account balance read','Account-level model billing read'],capabilities:['balance','cost'],maxRequests:2,history:'day',
    metrics:[
      ...atlasBalanceFields.map(([,key]): ProviderMetric => [key,'money','balance']),
      ['daily_model_cost','money','cost']
    ],
    metadata:{daily_model_cost:{...dailyAccount,aggregation:'sum',sourceDocsUrl:'https://www.atlascloud.ai/docs/public-api/model-costs'}}
  }
] satisfies readonly ProviderDefinition[]
