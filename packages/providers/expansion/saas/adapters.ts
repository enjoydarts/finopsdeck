import {browserStackAdapter} from '../../browserstack/adapter.ts'
import {sauceLabsAdapter} from '../../saucelabs/adapter.ts'
import {pagerdutyAdapter} from '../../pagerduty/adapter.ts'
import {circleciInsights} from '../../circleci/adapter.ts'
import {sumologicStatusAdapter} from '../../sumologic/adapter.ts'
import {segmentWorkspaceCalls} from '../../segment/adapter.ts'
import {bitlyAdapter} from '../../bitly/adapter.ts'
import type {Adapter} from '../../src/collectors.ts'

export const saasAdapters:readonly (readonly [string,Adapter])[]=[
  ['browserstack',browserStackAdapter],
  ['saucelabs',sauceLabsAdapter],
  ['circleci',circleciInsights],
  ['sumologic',sumologicStatusAdapter],
  ['pagerduty',pagerdutyAdapter],
  ['segment',segmentWorkspaceCalls],
  ['bitly',bitlyAdapter]
]
