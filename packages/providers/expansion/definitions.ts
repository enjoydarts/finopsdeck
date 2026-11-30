import {cloudDefinitions} from './cloud/definitions.ts'
import {commsDefinitions} from './comms/definitions.ts'
import {aiDefinitions} from './ai/definitions.ts'
import {saasDefinitions} from './saas/definitions.ts'
import {nextCloudDefinitions} from './cloud-next/definitions.ts'
import {nextSearchDefinitions} from './search-next/definitions.ts'
import {nextSaasDefinitions} from './saas-next/definitions.ts'
import {domainDefinitions} from './domains/definitions.ts'
import {platformCloudDefinitions} from './cloud-platforms/definitions.ts'
import type {ProviderDefinition} from '../src/provider-registration.ts'

export const expansionDefinitions: readonly ProviderDefinition[] = [
  ...cloudDefinitions,...commsDefinitions,...aiDefinitions,...saasDefinitions,
  ...nextCloudDefinitions,...nextSearchDefinitions,...nextSaasDefinitions,...domainDefinitions,...platformCloudDefinitions
]
export const expansionById = new Map(expansionDefinitions.map(definition => [definition.id, definition]))
