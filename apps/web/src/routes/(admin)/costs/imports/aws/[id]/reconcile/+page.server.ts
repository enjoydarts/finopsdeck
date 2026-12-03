import {error} from '@sveltejs/kit';
import {z} from 'zod';
import {t} from '$lib/i18n';
import {loadAwsInvoiceReconciliation} from '$lib/server/aws-invoice-reconciliation';
import type {PageServerLoad} from './$types';

const pageSize = 25;

export const load:PageServerLoad = async ({params,url,locals}) => {
  const awsId = z.uuid().safeParse(params.id);
  if (!awsId.success) error(404,t(locals.locale,'error.notFound'));
  const [value,...extras] = url.searchParams.getAll('invoice');
  const invoiceId = z.uuid().safeParse(value);
  if (!invoiceId.success || extras.length) error(400,t(locals.locale,'error.invalidForm'));
  const result = await loadAwsInvoiceReconciliation(locals.env.DB,awsId.data.toLowerCase(),invoiceId.data.toLowerCase());
  if (result.state === 'unavailable') error(409,t(locals.locale,'awsReconcile.unavailable'));
  if (result.state === 'invalidEvidence') error(422,t(locals.locale,'awsReconcile.invalidEvidence'));
  const {comparison} = result;
  const summary = comparison.result;
  const total = summary.state === 'ready' ? summary.rows.length : 0;
  const pages = Math.max(1,Math.ceil(total / pageSize));
  const rawPage = url.searchParams.get('page') ?? '';
  const page = /^[1-9]\d{0,3}$/.test(rawPage) ? Math.min(Number(rawPage),pages) : 1;
  const pagination = {page,pages,total};
  const offset = (page - 1) * pageSize;
  return {comparison:{...comparison,result:summary.state === 'ready'
    ? {...summary,rows:summary.rows.slice(offset,offset + pageSize)}
    : summary},pagination};
};
