import { previousUtcDay, ProviderError, type CollectionPage, type CollectionSource, type Manifest } from '../../plugin-sdk/src/index.ts'
import { collectReports } from '../src/collection-reports.ts'
import { openRouterActivity, openRouterCredits } from './adapter.ts'

export async function collectOpenRouterReports(
  manifest: Manifest, credentials: Record<string,string>, observedAt: string, fetcher: typeof fetch, historyDayEnd?: string
): Promise<CollectionPage> {
  const read: typeof fetch = async (input,init) => {
    const response = await fetcher(input,init)
    if (response.ok && (response.status !== 200 || response.headers.has('content-range'))) {
      if (response.body) void response.body.cancel().catch(() => {})
      throw new ProviderError('invalid_response')
    }
    return response
  }
  const resourceId = 'account'
  // Workspace keys can return partial Activity. Credits requires account-wide scope.
  let balance: CollectionPage
  try {
    balance = await collectReports(manifest,credentials,[{adapter:openRouterCredits,asOf:observedAt,resourceId}],read)
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error
    throw new ProviderError(error.code,error.retryAt,error.httpStatus,[
      {id:'credits',status:'unavailable',error:error.code},
      {id:'activity',status:'unavailable',error:error.code}
    ])
  }
  const credits: CollectionSource = {id:'credits',status:'available'}
  try {
    const asOf = historyDayEnd ?? observedAt
    const daily = await collectReports(manifest,credentials,[{adapter:openRouterActivity,asOf,resourceId}],read)
    return {
      observations:historyDayEnd ? daily.observations : [...balance.observations,...daily.observations],
      openRouterActivityDate:previousUtcDay(asOf).periodStart.slice(0,10),
      sources:[credits,{id:'activity',status:daily.observations.length ? 'available' : 'no_data'}]
    }
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error
    const sources: CollectionSource[] = [credits,{id:'activity',status:'unavailable',error:error.code}]
    if (historyDayEnd) throw new ProviderError(error.code,error.retryAt,error.httpStatus,sources)
    return {...balance,error:error.code,retryAt:error.retryAt,sources}
  }
}
