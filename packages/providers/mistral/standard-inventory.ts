import {decimal,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import {mistralMaxPages,mistralPageSize} from '../../plugin-sdk/src/mistral-usage.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'

function invalid():never { throw new ProviderError('invalid_response') }
function integer(value:unknown):string {
  return value instanceof JsonNumber ? decimal(value,true) : invalid()
}

// Both list endpoints use zero-based pages. Files explicitly requests the otherwise nullable total.
function pagination(fields:readonly string[]):NonNullable<Adapter['pagination']> {
  return {maxRequests:mistralMaxPages,async read(http) {
    const data:Record<string,unknown>[] = []
    const seen = new Set<string>()
    let expected:string|undefined
    for (let page=0; page<mistralMaxPages; page++) {
      const listing = object(await http.get(page))
      const total = integer(listing.total)
      if (expected!==undefined && total!==expected) invalid()
      expected = total
      const size = BigInt(total)
      const overBudget = size>BigInt(mistralMaxPages*mistralPageSize)
      const expectedLength = overBudget ? mistralPageSize : Math.min(mistralPageSize,Number(size)-data.length)
      if ((listing.object!==undefined && listing.object!=='list') || !Array.isArray(listing.data) ||
          listing.data.length!==expectedLength) return invalid()
      for (const raw of listing.data) {
        const item = object(raw)
        const id = item.id
        if (typeof id!=='string' || !id.length || id.trim()!==id || /[\x00-\x1f\x7f]/.test(id) || seen.has(id)) return invalid()
        seen.add(id)
        // Release file names, job outputs and other unneeded response fields with this page.
        data.push(Object.fromEntries(fields.map(field=>[field,item[field]])))
      }
      // Oversized lists still report an exact native count. Their first page cannot establish detail totals.
      if (overBudget || String(data.length)===total) return {total:listing.total,data}
    }
    return invalid()
  }}
}

function inventory(payload:Record<string,unknown>) {
  const total = integer(payload.total)
  const overBudget = BigInt(total)>BigInt(mistralPageSize*mistralMaxPages)
  if (!Array.isArray(payload.data) || payload.data.length!==(overBudget ? mistralPageSize : Number(total))) return invalid()
  const rows = payload.data.map(object)
  return {total,rows,complete:!overBudget}
}

const fileScope = {resourceId:'standard/files',coverage:'resource',completeness:'unknown'} as const
const files = {
  auth:'bearer',path:'/v1/files',source:'mistral-standard-files',pageParameter:'page',
  pagination:pagination(['bytes']),refreshMetrics:['standard_visible_files','standard_visible_file_bytes'],
  decode(payload) {
    const {total,rows,complete} = inventory(payload)
    const result:RawMetric[] = [['standard_visible_files',total,fileScope]]
    let bytes = 0n
    let known = true
    for (const file of rows) {
      if (file.bytes===null) known = false
      else bytes += BigInt(integer(file.bytes))
    }
    if (complete && known) result.push(['standard_visible_file_bytes',String(bytes),fileScope])
    return result
  }
} satisfies Adapter

const counters = ['total_requests','completed_requests','succeeded_requests','failed_requests'] as const
const statuses = new Set(['QUEUED','RUNNING','SUCCESS','FAILED','TIMEOUT_EXCEEDED','CANCELLATION_REQUESTED','CANCELLED'])
const batchScope = {resourceId:'standard/batches',coverage:'resource',completeness:'unknown'} as const
const batches = {
  auth:'bearer',path:'/v1/batch/jobs',source:'mistral-standard-batches',pageParameter:'page',
  pagination:pagination(['status',...counters]),
  refreshMetrics:['standard_visible_batch_jobs','standard_batch_jobs_by_status',...counters.map(field=>'standard_batch_'+field)],
  decode(payload) {
    const {total,rows,complete} = inventory(payload)
    const result:RawMetric[] = [['standard_visible_batch_jobs',total,batchScope]]
    const requests = {total_requests:0n,completed_requests:0n,succeeded_requests:0n,failed_requests:0n}
    const jobsByStatus = new Map<string,number>()
    for (const job of rows) {
      if (typeof job.status!=='string' || !statuses.has(job.status)) return invalid()
      jobsByStatus.set(job.status,(jobsByStatus.get(job.status) ?? 0)+1)
      for (const field of counters) requests[field] += BigInt(integer(job[field]))
    }
    if (!complete) return result
    for (const field of counters) result.push(['standard_batch_'+field,String(requests[field]),batchScope])
    for (const [status,count] of jobsByStatus) {
      result.push(['standard_batch_jobs_by_status',String(count),{
        ...batchScope,resourceId:batchScope.resourceId+'/status/'+status.toLowerCase()
      }])
    }
    return result
  }
} satisfies Adapter

export const mistralStandardInventory = [files,batches] as const
