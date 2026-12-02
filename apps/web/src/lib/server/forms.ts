import { error } from '@sveltejs/kit';
import { t, type Locale } from '$lib/i18n';
import { readBoundedBody } from './request-body';

export async function readForm(request: Request, locale: Locale, byteLimit = 32 * 1024): Promise<FormData> {
  const contentType = request.headers.get('content-type') ?? '';
  if (!/^(?:application\/x-www-form-urlencoded|multipart\/form-data)(?:;|$)/i.test(contentType)) {
    error(415, t(locale, 'error.invalidForm'));
  }
  const bytes = await readBoundedBody(request, byteLimit);
  if (!bytes) error(413, t(locale, 'error.invalidForm'));
  try {
    return await new Response(bytes, { headers: { 'content-type': contentType } }).formData();
  } catch {
    error(400, t(locale, 'error.invalidForm'));
  }
}
