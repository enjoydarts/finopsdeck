import {cloudDefinitions} from './cloud/definitions.ts'
import {commsDefinitions} from './comms/definitions.ts'
import {aiDefinitions} from './ai/definitions.ts'
import {saasDefinitions} from './saas/definitions.ts'
import type {ProviderDefinition} from '../src/provider-registration.ts'

export const expansionDefinitions: readonly ProviderDefinition[] = [...cloudDefinitions,...commsDefinitions,...aiDefinitions,...saasDefinitions]
export const expansionById = new Map(expansionDefinitions.map(definition => [definition.id, definition]))
