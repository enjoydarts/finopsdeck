import type {ProviderDefinition,ProviderMetric} from '../src/provider-registration.ts'

const accountDocs='https://docs.wasabi.com/apidocs/stats-api-get-v1standalone-utilizations'
const bucketDocs='https://docs.wasabi.com/apidocs/stats-api-get-v1standalone-bucket-utilizations'
export const wasabiMeters=[
  ['RawStorageSizeBytes','stored_bytes','bytes','gauge'],
  ['PaddedStorageSizeBytes','padded_storage_bytes','bytes','gauge'],
  ['DeletedStorageSizeBytes','deleted_storage_bytes','bytes','gauge'],
  ['UploadBytes','upload_bytes','bytes','period_total'],
  ['DownloadBytes','download_bytes','bytes','period_total'],
  ['NumAPICalls','api_requests','requests','period_total'],
  ['NumBillableObjects','billable_objects','count','gauge'],
  ['NumBillableDeletedObjects','billable_deleted_objects','count','gauge'],
  ['MetadataStorageSizeBytes','metadata_storage_bytes','bytes','gauge'],
  ['OrphanedStorageSizeBytes','orphaned_storage_bytes','bytes','gauge'],
  ['StorageWroteBytes','storage_written_bytes','bytes','period_total'],
  ['StorageReadBytes','storage_read_bytes','bytes','period_total']
] as const
export const accountMeters=[...wasabiMeters,['MinStorageChargeBytes','minimum_storage_charge_bytes','bytes','gauge']] as const

function scoped(scope:'account'|'resource') {
  const meters=scope==='account'?accountMeters:wasabiMeters
  const prefix=scope==='account'?'daily_':'daily_bucket_'
  const sourceDocsUrl=scope==='account'?accountDocs:bucketDocs
  return meters.map(([,suffix,unit,kind])=>{
    const key=prefix+suffix
    return {metric:[key,unit,kind] as ProviderMetric,key,definition:{scope,grain:'daily',history:true,sourceDocsUrl,
      aggregation:scope==='resource'?'none':kind==='gauge'?'last':'sum'} as const}
  })
}
const metrics=[...scoped('account'),...scoped('resource')]

export const wasabiDefinition:ProviderDefinition={
  id:'wasabi',name:'Wasabi',category:'cloud',origin:'https://stats.wasabisys.com',docsUrl:accountDocs,
  auth:'api_key',risk:'broad',scopes:['WasabiAccountStatsAccess','WasabiBucketStatsAccess'],
  capabilities:['usage'],history:'day',resources:true,maxRequests:5,
  fields:[
    {id:'accessKeyId',labelKey:'accessKeyId',kind:'text',required:true},
    {id:'secretAccessKey',labelKey:'secretAccessKey',kind:'secret',required:true}
  ],
  metrics:metrics.map(m=>m.metric),
  metadata:Object.fromEntries(metrics.map(m=>[m.key,m.definition]))
}
