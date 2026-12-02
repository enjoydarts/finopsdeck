import {error} from '@sveltejs/kit';
import {z} from 'zod';
import {t} from '$lib/i18n';
import {invoiceFileDownload,requestedInvoiceFormat} from '$lib/server/invoice-file-download';
import {loadInvoiceImport} from '$lib/server/invoice-imports';
import type {RequestHandler} from './$types';

export const GET:RequestHandler = async ({params,locals,url}) => {
  const format = requestedInvoiceFormat(url.searchParams);
  if (!format) error(400,t(locals.locale,'error.invalidForm'));
  const id = z.uuid().safeParse(params.id);
  if (!id.success) error(404,t(locals.locale,'error.notFound'));
  const report = await loadInvoiceImport(locals.env.DB,id.data.toLowerCase());
  if (!report || report.batch.undoneAt !== null) error(404,t(locals.locale,'error.notFound'));
  return invoiceFileDownload(format,report.rows.map(({invoice}) => invoice),'finopsdeck-invoices-' + report.batch.id);
};
