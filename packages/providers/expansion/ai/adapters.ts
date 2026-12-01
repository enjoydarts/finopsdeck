import {firecrawlAdapter} from '../../firecrawl/adapter.ts'
import {aimlapiAdapter} from '../../aimlapi/adapter.ts'
import {novitaBalance,novitaReports} from '../../novita/adapter.ts'
import type { Adapter, SupplementalAdapter } from '../../src/collectors.ts'
import {veniceBalance,veniceAnalytics,veniceLedger} from '../../venice/adapter.ts'
import {nanoBalance} from '../../nanogpt/adapter.ts'
import {siliconflowBalance} from '../../siliconflow/adapter.ts'
import {tavilyAdapter} from '../../tavily/adapter.ts'

export const aiAdapters: readonly (readonly [string,Adapter])[] = [
  ['aimlapi',aimlapiAdapter],['venice',veniceBalance],['tavily',tavilyAdapter],['firecrawl',firecrawlAdapter],
  ['novita',novitaBalance],['siliconflow',siliconflowBalance],['nanogpt',nanoBalance]
]
export const aiSupplementalAdapters: readonly (readonly [string,readonly SupplementalAdapter[]])[] = [
  ['venice',[veniceAnalytics,veniceLedger]],['novita',novitaReports]
]
