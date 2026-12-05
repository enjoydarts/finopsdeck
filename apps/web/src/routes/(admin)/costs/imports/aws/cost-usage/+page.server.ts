import {error} from '@sveltejs/kit';
import {t} from '$lib/i18n';
import {awsFocusCostUsageExportLimits} from '$lib/server/aws-focus-format';
import {
  listAwsFocusCostUsageCandidates,loadAwsFocusCostUsageArchive,readAwsCostUsageExportId,readAwsCostUsageExportIds
} from '$lib/server/aws-focus-cost-usage-export';
import type {PageServerLoad} from './$types';

const month = /^(?!0000)\d{4}-(?:0[1-9]|1[0-2])(?![\s\S])/;

export const load:PageServerLoad = async ({locals,url}) => {
  const params = url.searchParams;
  function single(key:string) {
    const [value,...extras] = params.getAll(key);
    if (extras.length) error(400,t(locals.locale,'error.invalidForm'));
    return value;
  }
  const from = single('from') ?? '';
  const to = single('to') ?? '';
  const rawAnchor = single('anchor');
  const rawBefore = single('before');
  const anchor = readAwsCostUsageExportId(rawAnchor);
  const before = readAwsCostUsageExportId(rawBefore);
  const preview = single('preview');
  if ((from && !month.test(from)) || (to && !month.test(to)) || (from && to && from > to) ||
    (rawAnchor !== undefined && !anchor) || (rawBefore !== undefined && !before) ||
    (preview !== undefined && preview !== '0' && preview !== '1')) error(400,t(locals.locale,'error.invalidForm'));

  const input = params.getAll('batch');
  const {DB} = locals.env;
  const {anchorArn,...page} = await listAwsFocusCostUsageCandidates(DB,{anchor,from,to,before});
  const selection = readAwsCostUsageExportIds(input);
  const selectedIds = selection ?? (page.anchor && preview !== '0' && preview !== '1' && !input.length ? [page.anchor] : []);
  const shouldPreview = preview === '1' || (preview !== '0' && input.length > 0);
  const loaded = anchor && !page.anchor ? {state:'invalid',reason:'unavailable'} as const
    : shouldPreview ? await loadAwsFocusCostUsageArchive(DB,input,anchorArn) : null;
  // Returning only the archive identity and summary keeps CSV cells out of the page data response.
  const result = loaded?.state === 'ready'
    ? {state:'ready' as const,exportArn:loaded.exportArn,months:loaded.months,rowCount:loaded.rowCount,bytes:loaded.bytes} : loaded;
  const canDownload = locals.member?.role === 'owner' || locals.member?.role === 'admin';
  return {...page,selectedIds,limit:awsFocusCostUsageExportLimits.batches,months:{from,to},result,canDownload};
};
