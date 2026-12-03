import {gcpFocusArchive} from '$lib/server/gcp-billing-imports';
import {gcpBillingPage} from '$lib/server/gcp-billing-page';

export const {load,actions} = gcpBillingPage('focus',gcpFocusArchive);
