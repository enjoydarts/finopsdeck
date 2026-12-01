import {bulkSmsAdapter} from '../../bulksms/adapter.ts'
import {mailtrapAdapter} from '../../mailtrap/adapter.ts'
import {plivoAccount} from '../../plivo/adapter.ts'
import {telnyxPrimaryAdapter} from '../../telnyx/adapter.ts'
import type {Adapter} from '../../src/collectors.ts'
import {balance as birdBalance} from '../../bird/data.ts'

export const commsAdapters: readonly (readonly [string,Adapter])[] = [
  ['telnyx',telnyxPrimaryAdapter],
  ['bird',{path:'/balance',auth:'bird',source:'bird-legacy-balance',allowEmpty:true,decode:birdBalance}],
  ['plivo',plivoAccount],
  ['bulksms',bulkSmsAdapter],
  ['mailtrap',mailtrapAdapter]
]
