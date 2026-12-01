import {dynadotAdapter} from '../../dynadot/adapter.ts'
import {nameSiloAdapter} from '../../namesilo/adapter.ts'
import type {Adapter,SupplementalAdapter} from '../../src/collectors.ts'
import {dnsimpleBilling,dnsimpleReports} from '../../dnsimple/adapter.ts'
import {gandiBilling} from '../../gandi/adapter.ts'

export const domainAdapters: readonly (readonly [string,Adapter])[] = [
  ['dynadot',dynadotAdapter],
  ['namesilo',nameSiloAdapter],
  ['gandi',gandiBilling],
  ['dnsimple',dnsimpleBilling]
]
export const domainSupplementalAdapters: readonly (readonly [string,readonly SupplementalAdapter[]])[] = [
  ['dnsimple',dnsimpleReports]
]
