import {error} from '@sveltejs/kit';
import {t} from '$lib/i18n';
import {invoiceFileDownload,requestedInvoiceFormat} from '$lib/server/invoice-file-download';
import type {RequestHandler} from './$types';

export const GET:RequestHandler = ({locals,url}) => {
  const format = requestedInvoiceFormat(url.searchParams);
  if (!format) error(400,t(locals.locale,'error.invalidForm'));
  return invoiceFileDownload(format,[],'finopsdeck-invoice-template');
};
