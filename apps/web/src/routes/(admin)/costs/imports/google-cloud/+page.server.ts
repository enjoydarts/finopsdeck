import {confirmGcpBillingImport,createGcpBillingPreview,listGcpBillingImports,loadGcpBillingImport,
  undoGcpBillingImport} from '$lib/server/gcp-billing-imports';
import {gcpBillingPage} from '$lib/server/gcp-billing-page';

const page = gcpBillingPage('standard',{
  list:listGcpBillingImports,load:loadGcpBillingImport,preview:createGcpBillingPreview,
  confirm:confirmGcpBillingImport,undo:undoGcpBillingImport
});
export const load = page.load;
export const actions: typeof page.actions = {
  preview:page.actions.preview,confirm:page.actions.confirm,undo:page.actions.undo
};
