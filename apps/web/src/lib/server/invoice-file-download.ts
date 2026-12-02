import {encodeInvoiceFile,type InvoiceFileFormat,type InvoiceInput} from './invoice-file-format.ts';

export function requestedInvoiceFormat(query:URLSearchParams):InvoiceFileFormat | null {
  const [format,...others] = query.getAll('format');
  return !others.length && (format === 'csv' || format === 'json') ? format : null;
}

export function invoiceFileDownload(format:InvoiceFileFormat,invoices:readonly InvoiceInput[],name:string) {
  return new Response(encodeInvoiceFile(format,invoices),{headers:{
    'content-type':format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
    'content-disposition':`attachment; filename="${name}.${format}"`,
    'cache-control':'private, no-store'
  }});
}
