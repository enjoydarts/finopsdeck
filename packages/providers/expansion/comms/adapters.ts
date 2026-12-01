import {plivoAccount} from '../../plivo/adapter.ts'
import {telnyxPrimaryAdapter} from '../../telnyx/adapter.ts'
import {currency,decimal,object,previousUtcDay,ProviderError} from '../../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric,ReadContext} from '../../src/collectors.ts'
import {mailtrapStats} from './definitions.ts'
import {balance as birdBalance} from '../../bird/data.ts'

function bulkSms(payload:Record<string,unknown>):RawMetric[] {
  const credits = object(payload.credits)
  const quota = object(payload.quota)
  const points:RawMetric[] = [['account_credits',credits.balance]]
  if (credits.limit != null) points.push(['credit_limit',decimal(credits.limit,true)])
  for (const [key,id] of [['size','daily_message_limit'],['remaining','daily_messages_remaining']] as const) {
    if (quota[key] != null) points.push([id,decimal(quota[key],true)])
  }
  return points
}

function mailtrap(payload:Record<string,unknown>,ctx:ReadContext):RawMetric[] {
  const period = previousUtcDay(ctx.asOf)
  const details = {...period,reportedDate:period.periodStart.slice(0,10)}
  return mailtrapStats.flatMap((name):RawMetric[] => {
    const readings:RawMetric[] = [['daily_' + name + '_count',decimal(payload[name + '_count'],true),details]]
    const raw = payload[name + '_rate']
    if (raw != null) {
      const rate = decimal(raw)
      if (rate !== '1' && rate !== '0' && !rate.startsWith('0.')) throw new ProviderError('invalid_response')
      readings.push(['daily_' + name + '_rate',decimal(rate + 'e2'),details])
    }
    return readings
  })
}

export const commsAdapters: readonly (readonly [string,Adapter])[] = [
  ['telnyx',telnyxPrimaryAdapter],
  ['bird',{path:'/balance',auth:'bird',source:'bird-legacy-balance',allowEmpty:true,decode:birdBalance}],
  ['plivo',plivoAccount],
  ['bulksms',{path:'/v1/profile',auth:'basic',decode:bulkSms}],
  ['mailtrap',{path:'/api/accounts/{accountId}/stats',auth:'mailtrap',window:'previous_utc_day_sendgrid',history:'day',decode:mailtrap}]
]
