import {serpexAdapter} from '../../serpex/adapter.ts'
import {searchApiAdapter} from '../../searchapi/adapter.ts'
import {serpapiAdapter} from '../../serpapi/adapter.ts'
import {scraperapiAdapter} from '../../scraperapi/adapter.ts'
import {scrapingAntAdapter} from '../../scrapingant/adapter.ts'
import {scrapingBeeAdapter} from '../../scrapingbee/adapter.ts'
import {dataForSeoPrimary} from '../../dataforseo/adapter.ts'
import {brightdataBalance,brightdataReports} from '../../brightdata/adapter.ts'
import type { Adapter, SupplementalAdapter } from '../../src/collectors.ts'
import { apifyHistory, apifyLimits, apifyPlan, apifyUsage } from '../../apify/adapter.ts'

export const nextSearchAdapters:readonly (readonly [string,Adapter])[] = [
  ['apify',apifyLimits],['serpapi',serpapiAdapter],['searchapi',searchApiAdapter],['scrapingbee',scrapingBeeAdapter],['scrapingant',scrapingAntAdapter],
  ['scraperapi',scraperapiAdapter],['dataforseo',dataForSeoPrimary],['serpex',serpexAdapter],['brightdata',brightdataBalance]
]
export const nextSearchSupplementalAdapters:readonly (readonly [string,readonly SupplementalAdapter[]])[] = [
  ['apify',[apifyUsage,apifyPlan,apifyHistory]],['brightdata',brightdataReports]
]
