import { error } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { hasPasskey } from '$lib/server/passkeys';
import { readInstallationTransferForOwner } from '$lib/server/workspace-installation-transfer';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({locals,url}) => {
  const member = locals.member;
  if (member?.role !== 'owner') error(403,t(locals.locale,'error.forbidden'));
  const db = locals.env.DB;
  const [transfer,canUsePasskey] = await Promise.all([
    readInstallationTransferForOwner(db,member.id,url.origin),
    hasPasskey(db,url.origin,member.id)
  ]);
  return {...transfer,memberId:member.id,canUsePasskey};
};
