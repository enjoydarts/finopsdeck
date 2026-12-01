import {searchApiAdapter} from '../../searchapi/adapter.ts'
import {serpapiAdapter} from '../../serpapi/adapter.ts'
import {scraperapiAdapter} from '../../scraperapi/adapter.ts'
import {scrapingAntAdapter} from '../../scrapingant/adapter.ts'
import {scrapingBeeAdapter} from '../../scrapingbee/adapter.ts'
import {dataForSeoPrimary} from '../../dataforseo/adapter.ts'
import {brightdataBalance,brightdataReports} from '../../brightdata/adapter.ts'
import { decimal, object, ProviderError } from '../../../plugin-sdk/src/index.ts'
import type { Adapter, RawMetric, SupplementalAdapter } from '../../src/collectors.ts'
import { apifyHistory, apifyLimits, apifyPlan, apifyUsage } from '../../apify/adapter.ts'

type Row = Record<string,unknown>
type Detail = RawMetric[2]
function bad():never { throw new ProviderError('invalid_response') }
function fields(row:Row,mapping:readonly (readonly [string,string])[],details?:Detail):RawMetric[] {
  return mapping.flatMap(([field,id]):RawMetric[] => row[field] == null ? [] : [[id,row[field],details]])
}
const serpex:Adapter = {auth:'bearer',path:'/api/usage?days=7',decode(row) {
  if (decimal(row.effective_days,true) !== '7') bad()
  return [...fields(object(row.credits),[['balance','remaining_credits'],['totalUsed','credits_used']]),
    ...fields(object(row.statistics),[['totalRequests','requests_7d'],['successfulRequests','successful_7d'],
      ['failedRequests','failed_7d'],['noResultsRequests','no_results_7d']])]
}}
export const nextSearchAdapters:readonly (readonly [string,Adapter])[] = [
  ['apify',apifyLimits],['serpapi',serpapiAdapter],['searchapi',searchApiAdapter],['scrapingbee',scrapingBeeAdapter],['scrapingant',scrapingAntAdapter],
  ['scraperapi',scraperapiAdapter],['dataforseo',dataForSeoPrimary],['serpex',serpex],['brightdata',brightdataBalance]
]
export const nextSearchSupplementalAdapters:readonly (readonly [string,readonly SupplementalAdapter[]])[] = [
  ['apify',[apifyUsage,apifyPlan,apifyHistory]],['brightdata',brightdataReports]
]
