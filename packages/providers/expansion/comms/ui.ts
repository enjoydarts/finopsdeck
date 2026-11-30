import telnyx from '../../telnyx/messages/index.ts'
import bird from '../../bird/messages/index.ts'
import plivo from '../../plivo/messages/index.ts'
import bulksms from '../../bulksms/messages/index.ts'
import mailtrap from '../../mailtrap/messages/index.ts'

export {commsGuides} from './guide.ts'
export const commsMessages = {telnyx,bird,plivo,bulksms,mailtrap}
