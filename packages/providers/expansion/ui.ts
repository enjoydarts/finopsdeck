import {cloudGuides,cloudMessages} from './cloud/ui.ts'
import {commsGuides,commsMessages} from './comms/ui.ts'
import {aiGuides,aiMessages} from './ai/ui.ts'
import {saasGuides,saasMessages} from './saas/ui.ts'
import {nextCloudGuides,nextCloudMessages} from './cloud-next/ui.ts'
import {nextSearchGuides,nextSearchMessages} from './search-next/ui.ts'
import {nextSaasGuides,nextSaasMessages} from './saas-next/ui.ts'
import {domainGuides,domainMessages} from './domains/ui.ts'
import {platformCloudGuides,platformCloudMessages} from './cloud-platforms/ui.ts'

export const expansionGuides = [
  ...cloudGuides,...commsGuides,...aiGuides,...saasGuides,
  ...nextCloudGuides,...nextSearchGuides,...nextSaasGuides,...domainGuides,...platformCloudGuides
]
export const expansionMessages = {
  ...cloudMessages,...commsMessages,...aiMessages,...saasMessages,
  ...nextCloudMessages,...nextSearchMessages,...nextSaasMessages,...domainMessages,...platformCloudMessages
}
