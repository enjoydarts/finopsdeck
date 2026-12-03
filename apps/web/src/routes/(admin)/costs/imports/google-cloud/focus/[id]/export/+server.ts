import {gcpFocusArchive} from '$lib/server/gcp-billing-imports';
import {gcpBillingDownload} from '$lib/server/gcp-billing-download';

export const GET = gcpBillingDownload(gcpFocusArchive.loadSource);
