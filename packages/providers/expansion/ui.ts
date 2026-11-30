import {cloudGuides,cloudMessages} from './cloud/ui.ts'
import {commsGuides,commsMessages} from './comms/ui.ts'
import {aiGuides,aiMessages} from './ai/ui.ts'
import {saasGuides,saasMessages} from './saas/ui.ts'

export const expansionGuides = [...cloudGuides,...commsGuides,...aiGuides,...saasGuides]
export const expansionMessages = {...cloudMessages,...commsMessages,...aiMessages,...saasMessages}
