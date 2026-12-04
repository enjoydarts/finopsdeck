import { error } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { bootstrapMemberId } from '$lib/server/auth';
import { hasPasskey } from '$lib/server/passkeys';
import { listWorkspaceMembers } from '$lib/server/workspace-invitations';
import { listRecoveryRequests } from '$lib/server/workspace-passkey-recovery';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
  const owner = locals.member;
  if (owner?.role !== 'owner') error(403, t(locals.locale, 'error.forbidden'));
  const db = locals.env.DB;
  const [members, requests, canUsePasskey] = await Promise.all([
    listWorkspaceMembers(db, owner.id),
    listRecoveryRequests(db, owner.id),
    hasPasskey(db, url.origin, owner.id)
  ]);
  return {
    members: members.filter((member) => member.status === 'active' && member.id !== owner.id && member.id !== bootstrapMemberId),
    requests,
    ownerId: owner.id,
    recoverUrl: new URL('/recover', url.origin).href,
    canUsePasskey,
    canUseAccessKey: owner.id === bootstrapMemberId
  };
};
