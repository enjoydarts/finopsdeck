import {confirmGcpBillingImport,createGcpBillingPreview,listGcpBillingImports,loadGcpBillingImport,
  undoGcpBillingImport} from '$lib/server/gcp-billing-imports';
import {gcpBillingPage} from '$lib/server/gcp-billing-page';

export const {load,actions} = gcpBillingPage('standard',{
  list:listGcpBillingImports,load:loadGcpBillingImport,preview:createGcpBillingPreview,
  confirm:confirmGcpBillingImport,undo:undoGcpBillingImport
});
