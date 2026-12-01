import {object,ProviderError} from '../../plugin-sdk/src/index.ts'

const failureFields=new Set(['error','errors','errorcode','errormessage','failure','failures'])
const partialFields=new Set(['partial','ispartial','incomplete','isincomplete','truncated','istruncated','hasmore','moreresults',
  'hasnext','hasnextpage','next','nexturl','nextlink','nextcursor','nextpage','nextpageurl','nextpageuri','nextpagelink','nextpagetoken','nexttoken','continuation','continuationtoken'])
const pageFields=new Set(['pagination','paging','pageinfo'])
const completeFields=new Set(['complete','iscomplete','success','ok'])

/** Empty or partially returned data can retire a previously measured quota or project. */
export function supabaseObject(input:unknown,organizationPage=false,variantMetadata=false):Record<string,unknown> {
  const row=object(input)
  for (const [key,value] of Object.entries(row)) {
    const name=key.replace(/[-_]/g,'').toLowerCase()
    if (failureFields.has(name) && value!=null && !(Array.isArray(value) && !value.length)) throw new ProviderError('invalid_response')
    if (partialFields.has(name) && value!=null && value!==false && value!=='') throw new ProviderError('invalid_response')
    if (completeFields.has(name) && value!==true) throw new ProviderError('invalid_response')
    if (name==='status' && typeof value==='string' && ['error','failed','partial','incomplete','truncated'].includes(value.toLowerCase())) {
      throw new ProviderError('invalid_response')
    }
    if (pageFields.has(name) && !(organizationPage && key==='pagination')) throw new ProviderError('invalid_response')
    if (((name==='meta' && !variantMetadata) || name==='metadata' || name==='links') && value!=null) {
      // None of the reviewed reports uses a metadata envelope for continuation.
      // Inspect a returned envelope without inspecting unrelated provider-supplied free text.
      if (Array.isArray(value)) {
        if (value.length) throw new ProviderError('invalid_response')
      } else supabaseObject(value)
    }
  }
  return row
}
