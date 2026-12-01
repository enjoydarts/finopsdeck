import {mailjetSupplemental} from '../mailjet/adapter.ts'
import type {SupplementalAdapter} from './collectors.ts'

export const serviceHistorySupplemental = new Map<string,readonly SupplementalAdapter[]>([
  ['mailjet',mailjetSupplemental]
])
