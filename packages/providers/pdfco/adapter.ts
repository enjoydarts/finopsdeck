import {decimal,JsonNumber,ProviderError,type Manifest} from '../../plugin-sdk/src/index.ts'
import {collectReports} from '../src/collection-reports.ts'
import type {Adapter} from '../src/collectors.ts'

export const pdfcoAdapter:Adapter={
  path:'/v1/account/credit/balance',auth:'pdfco-report-read',source:'account-balance',refreshMetrics:['remaining_credits'],
  decode(row){
    // Document-processing responses can also contain remainingCredits. This endpoint returns one field.
    if(Object.keys(row).length!==1||!(row.remainingCredits instanceof JsonNumber))throw new ProviderError('invalid_response')
    return [['remaining_credits',decimal(row.remainingCredits,true)]]
  }
}

export function collectPdfcoPage(manifest:Manifest,credentials:Record<string,string>,asOf:string,
  fetcher:typeof fetch=fetch,receivedAt?:()=>string){
  return collectReports(manifest,credentials,[{adapter:pdfcoAdapter,asOf,resourceId:'account',receivedAt}],fetcher)
}
