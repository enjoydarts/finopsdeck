import {error} from '@sveltejs/kit';
import {t} from '$lib/i18n';
import {readAzureCostUsageExportId,readAzureCostUsageExportIds} from '$lib/server/azure-focus-cost-usage-export';

export function readSelection(params:URLSearchParams,locale:App.Locals['locale'],paging = false) {
  for (const key of params.keys()) {
    if (key !== 'batch' && key !== 'anchor' && !(paging && key === 'before')) {
      error(400,t(locale,'error.invalidForm'));
    }
  }

  function readId(key:'anchor'|'before') {
    const [value,...extras] = params.getAll(key);
    if (value === undefined) return undefined;
    const id = readAzureCostUsageExportId(value);
    if (extras.length || !id) error(400,t(locale,'error.invalidForm'));
    return id;
  }

  const anchor = readId('anchor');
  const before = readId('before');
  const input = params.getAll('batch');
  const selected = input.length || !paging ? readAzureCostUsageExportIds(input) : [];
  if (!selected) error(400,t(locale,'azureNativeExport.errorSelection'));
  return {anchor,before,selected};
}
