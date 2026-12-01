import type {SupplementalAdapter} from './collectors.ts'
import {accountAdapter,analyticsAdapter} from '../mailersend/data.ts'

export const mailAccountSupplemental = new Map<string,readonly SupplementalAdapter[]>([
  ['mailersend',[accountAdapter,analyticsAdapter]]
])
