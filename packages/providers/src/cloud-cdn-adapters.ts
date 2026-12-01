import type { Adapter } from './collectors.ts'
import {bunnyStatistics} from '../bunny/adapter.ts'
import {hetznerServer} from '../hetzner/data.ts'
import {falBalance} from '../fal/adapter.ts'

export const cloudCdnAdapters: readonly (readonly [string, Adapter])[] = [
  ['fal',falBalance],
  ['hetzner',hetznerServer],
  ['bunny',bunnyStatistics]
]
