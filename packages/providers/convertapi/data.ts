import {decimal,instant,JsonNumber,object,ProviderError} from '../../plugin-sdk/src/index.ts'
import type {RawMetric} from '../src/collectors.ts'
import {activityKeys,formatKeys} from './definition.ts'

function invalid():never{throw new ProviderError('invalid_response')}
function integer(raw:unknown){
 if(!(raw instanceof JsonNumber)||!/^\d{1,19}$/.test(raw.source)||BigInt(raw.source)>9223372036854775807n)return invalid()
 return decimal(raw,true)
}
export function convertapiAccount(raw:unknown):RawMetric[]{
 const r=object(raw)
 // Additional legacy user fields are documented. Refuse operational errors and partial envelopes.
 for(const key of Object.keys(r)){
  const name=key.replaceAll('_','').toLowerCase()
  if(/^(?:code|statuscode|errors?|messages?|(?:is)?(?:partial|partialresult|incomplete|truncated)|next.*|hasmore|hasnext(?:page)?|pagination|pager|cursor|totalcount|pagecount|pages|pageinfo)$/.test(name)||
   /^(?:is)?(?:success|complete)$/.test(name)&&r[key]!==true)invalid()
 }
 const points:RawMetric[]=[]
 if(r.ConversionsConsumed!=null)points.push(['used_conversions',integer(r.ConversionsConsumed)])
 if(r.ConversionsTotal!=null)points.push(['included_conversions',integer(r.ConversionsTotal)])
 if(r.Active!=null){
  if(typeof r.Active!=='boolean')invalid()
  points.push(['account_active',r.Active?'1':'0'])
 }
 if(!points.length)invalid()
 return points
}
// Converter tokens from the public /info/openapi catalog. Arbitrary source strings never become stored resource names.
const publicFormats=new Set(('ai barcode bmp compare compress crop csv data dcm delete-pages djvu doc document docx dotx dwf dwg dxf email eml eps epub extract '+
 'extract-attachments extract-images facturx fdf-extract fdf-import file fillable flatten gif heic heif html ico image image-watermark images jfif join jpg json jxl key log md '+
 'merge meta metadata mhtml mobi moderate msg numbers ocr odc odf odg odp ods odt office pages pcl pdf pdf-watermark pdfa pdfua peppol png pnm po potx ppsx ppt pptx '+
 'print prn protect ps psd pub qrcode rasterize redact remove-watermark repair resize rotate rtf split svg template text-watermark tiff tiff-fax translate txt unprotect '+
 'validate vsdx webp wpd xls xlsb xlsx xltx xml zip zugferd').split(' '))
const eventKeys=['CreatedAt','Result','ExecutionTime','Converter','SourceFormat','DestinationFormat','Ip','Source','Error']
function localEvent(raw:unknown){
 if(typeof raw!=='string')return invalid()
 const parts=/^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)?$/.exec(raw)
 if(!parts)return invalid()
 const wall=parts[1]+'T'+parts[2],fraction=(parts[3]??'').padEnd(9,'0'),offset=parts[4]
 if(offset&&offset!=='Z'&&(!/^[+-](?:0\d|1[0-4]):[0-5]\d$/.test(offset)||offset.slice(1,3)==='14'&&!offset.endsWith(':00')))invalid()
 const stamp=instant(wall+'.'+fraction+(offset??'Z'))
 if(stamp.slice(0,10)!==parts[1])invalid()
 return {date:parts[1]!,identity:stamp.slice(0,19)+'.'+fraction}
}
type Counts={ok:number;failed:number}
function increment(c:Counts,success:boolean){if(success)c.ok++;else c.failed++}
function metrics(keys:string[],counts:Counts,day:string,resourceId?:string):RawMetric[]{
 const scope={reportedDate:day,completeness:'unknown' as const,...(resourceId?{resourceId}:{})}
 return [counts.ok+counts.failed,counts.ok,counts.failed].map((v,i)=>[keys[i]!,String(v),scope])
}
export function convertapiActivity(raw:unknown,day:string){
 if(!Array.isArray(raw))return invalid()
 if(raw.length>5000)throw new ProviderError('response_too_large')
 const start=Date.parse(instant(day+'T00:00:00Z',true)),before=new Date(start-86400000).toISOString().slice(0,10),
  after=new Date(start+86400000).toISOString().slice(0,10)
 const groups=new Map<string,Counts>(),count:Counts={ok:0,failed:0},seen=new Set<string>()
 let formatsComplete=true
 for(const item of raw){
  const r=object(item)
  if(Object.keys(r).some(k=>!eventKeys.includes(k))||typeof r.Result!=='boolean')return invalid()
  const time=localEvent(r.CreatedAt)
  if(time.date<before||time.date>after)invalid()
  if(time.date!==day)continue
  if(r.ExecutionTime!=null&&(!(r.ExecutionTime instanceof JsonNumber)||!/^\d{1,10}$/.test(r.ExecutionTime.source)||
    BigInt(r.ExecutionTime.source)>2147483647n))invalid()
  for(const key of ['Converter','Ip','Source','Error'])if(r[key]!=null&&typeof r[key]!=='string')invalid()
  if(r.Result&&r.Error)invalid()
  // This unpaged response has no event ID. Compare transient source fields to identify indistinguishable records.
  const identity=JSON.stringify([time.identity,...eventKeys.slice(1).map(k=>r[k] instanceof JsonNumber?r[k].source:r[k])])
  if(seen.has(identity))invalid()
  seen.add(identity)
  increment(count,r.Result)
  if(typeof r.SourceFormat!=='string'||typeof r.DestinationFormat!=='string'||!publicFormats.has(r.SourceFormat)||
   !publicFormats.has(r.DestinationFormat)){formatsComplete=false;continue}
  const resource='format/'+r.SourceFormat+'/'+r.DestinationFormat
  const bucket=groups.get(resource)??{ok:0,failed:0}
  increment(bucket,r.Result);groups.set(resource,bucket)
 }
 return {points:count.ok||count.failed?metrics(activityKeys,count,day):[],groups,formatsComplete,day}
}
export function convertapiFormats(activity:ReturnType<typeof convertapiActivity>):RawMetric[]{
 if(!activity.formatsComplete)return invalid()
 return [...activity.groups.keys()].sort().flatMap(key=>metrics(formatKeys,activity.groups.get(key)!,activity.day,key))
}
