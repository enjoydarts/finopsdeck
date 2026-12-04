import { error, fail } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { findInstallationAuthority } from '$lib/server/auth';
import { readForm } from '$lib/server/forms';
import { hasPasskey } from '$lib/server/passkeys';
import {
  createWorkspaceInvitation,
  listWorkspaceInvitations,
  listWorkspaceMembers,
  revokeWorkspaceInvitation
} from '$lib/server/workspace-invitations';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
  const member = locals.member;
  if (member?.role !== 'owner') error(403, t(locals.locale, 'error.forbidden'));
  const db = locals.env.DB;
  const [invitations, members, canUsePasskey, authority] = await Promise.all([
    listWorkspaceInvitations(db, member.id),
    listWorkspaceMembers(db, member.id),
    hasPasskey(db, url.origin, member.id),
    findInstallationAuthority(db)
  ]);
  return {
    invitations,
    members: members.map((entry) => ({ ...entry, manageable: authority!==null && entry.id !== authority.ownerId })),
    joinUrl: new URL('/join', url.origin).href,
    actorId: member.id,
    canUseAccessKey: member.id === authority?.ownerId,
    canUsePasskey
  };
};

export const actions: Actions = {
  invite: async ({ request, locals }) => {
    const member = locals.member;
    if (member?.role !== 'owner') return fail(403, { error: 'error.forbidden' as const });
    const form = await readForm(request, locals.locale);
    const result = await createWorkspaceInvitation(
      locals.env.DB, member.id, form.get('displayName'), form.get('role')
    );
    if (result.status === 'created') return { success: 'team.invited' as const, code: result.code };
    if (result.status === 'forbidden') return fail(403, { error: 'error.forbidden' as const });
    if (result.status === 'limit') return fail(409, { error: 'team.inviteLimit' as const });
    return fail(400, { error: 'error.invalidForm' as const });
  },
  revoke: async ({ request, locals }) => {
    const member = locals.member;
    if (member?.role !== 'owner') return fail(403, { error: 'error.forbidden' as const });
    const form = await readForm(request, locals.locale);
    if (!await revokeWorkspaceInvitation(locals.env.DB, member.id, form.get('inviteId'))) {
      return fail(409, { error: 'team.inviteUnavailable' as const });
    }
    return { success: 'team.revoked' as const };
  }
};
