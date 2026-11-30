import {currency,decimal,object,previousUtcDay,ProviderError} from '../../../plugin-sdk/src/index.ts'
import type {Adapter,RawMetric,ReadContext} from '../../src/collectors.ts'
import {mailtrapStats} from './definitions.ts'

function telnyx(payload:Record<string,unknown>):RawMetric[] {
  const row = object(payload.data)
  const details = {currency:currency(row.currency)}
  return [['account_balance',row.balance,details],['available_credit',row.available_credit,details],
    ['credit_limit',row.credit_limit,details]]
}

const birdCurrencies = new Map([['euros','EUR'],['pounds','GBP'],['dollars','USD']])
function bird(payload:Record<string,unknown>):RawMetric[] {
  if (payload.payment === 'postpaid') return []
  if (payload.payment !== 'prepaid' || typeof payload.type !== 'string') throw new ProviderError('invalid_response')
  if (payload.type === 'credits') return [['account_credits',payload.amount]]
  return [['account_balance',payload.amount,{currency:currency(birdCurrencies.get(payload.type) ?? payload.type)}]]
}

function plivo(payload:Record<string,unknown>,ctx:ReadContext):RawMetric[] {
  if (typeof payload.auth_id !== 'string' || !/^MA[A-Za-z0-9]+$/.test(payload.auth_id) ||
    ctx.resourceId.startsWith('organization/') && ctx.resourceId !== 'organization/' + payload.auth_id) {
    throw new ProviderError('invalid_response')
  }
  return [['account_balance',payload.cash_credits,{currency:'USD'}]]
}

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
  ['telnyx',{path:'/v2/balance',auth:'bearer',decode:telnyx}],
  ['bird',{path:'/balance',auth:'bird',allowEmpty:true,decode:bird}],
  ['plivo',{path:'/v1/Account/{authId}/',auth:'basic',resourceId:credentials=>'organization/' + credentials.authId,decode:plivo}],
  ['bulksms',{path:'/v1/profile',auth:'basic',decode:bulkSms}],
  ['mailtrap',{path:'/api/accounts/{accountId}/stats',auth:'mailtrap',window:'previous_utc_day_sendgrid',history:'day',decode:mailtrap}]
]
