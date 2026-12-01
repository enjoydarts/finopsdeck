import {currency,decimal,previousUtcDay,ProviderError} from '../../plugin-sdk/src/index.ts'
import {aircloudRoutes} from '../../plugin-sdk/src/aircloud.ts'
import {dimensionId,nonnegative} from '../src/usage-quantities.ts'
import type {Adapter,RawMetric} from '../src/collectors.ts'

const measures=['requests','billed_requests','input_tokens','cached_input_tokens','output_tokens','spend'] as const
export const chargebackIds=measures.map(key=>'daily_inference_'+key)
const columns=['period_start','period_end','project_id','project_name','model',...measures,'currency']
function invalid():never {throw new ProviderError('invalid_response')}

// Project names may contain commas, quotes or newlines. Parse quoted cells, then discard the names.
function csvRows(raw:unknown) {
  if (typeof raw!=='string' || !raw.length) return invalid()
  const source=raw.replace(/^\uFEFF/,'')
  const cell=/(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|\n|$)/y
  const rows:string[][]=[]
  let row:string[]=[]
  while (cell.lastIndex<source.length) {
    const match=cell.exec(source)
    if (!match) return invalid()
    row.push(match[1]===undefined ? match[2]! : match[1].replace(/""/g,'"'))
    if (row.length>columns.length) return invalid()
    if (match[3]!==',') { rows.push(row);row=[] }
  }
  if (row.length || !rows.length) return invalid()
  return rows
}
export const aircloudChargeback:Adapter={
  path:aircloudRoutes.chargeback,auth:'bearer',source:'aircloud-chargeback',history:'day',allowEmpty:true,refreshMetrics:chargebackIds,
  pagination:{maxRequests:2,read:http=>http.get()},
  decode(payload,ctx) {
    const [header,...rows]=csvRows(payload.csv)
    if (header!.length!==columns.length || !columns.every(key=>header!.includes(key))) return invalid()
    const period=previousUtcDay(ctx.asOf),date=period.periodStart.slice(0,10)
    const seen=new Set<string>(),points:RawMetric[]=[]
    for (const row of rows) {
      if (row.length!==header!.length) return invalid()
      const get=(key:string)=>row[header!.indexOf(key)]!
      if (get('period_start')!==date || get('period_end')!==date) return invalid()
      const project=get('project_id').toLowerCase(),model=get('model')
      if ((project && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(project)) ||
          !/^[a-zA-Z0-9][a-zA-Z0-9_.\/-]{0,191}$/.test(model)) return invalid()
      const scope=project ? dimensionId(ctx.resourceId,'project',project) : ctx.resourceId+'/unassigned-project'
      const resourceId=dimensionId(scope,'model',model)
      if (seen.has(resourceId)) return invalid()
      seen.add(resourceId)
      const code=currency(get('currency'))
      if (BigInt(decimal(get('billed_requests'),true))>BigInt(decimal(get('requests'),true)) ||
          BigInt(decimal(get('cached_input_tokens'),true))>BigInt(decimal(get('input_tokens'),true))) return invalid()
      for (const key of measures) {
        const spend=key==='spend'
        points.push(['daily_inference_'+key,spend ? nonnegative(get(key)) : decimal(get(key),true),
          {...period,resourceId,coverage:'resource',...(spend ? {currency:code} : {})}])
      }
    }
    return points
  }
}
