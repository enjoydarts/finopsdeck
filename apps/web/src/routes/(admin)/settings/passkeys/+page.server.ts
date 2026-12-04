import { error } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { bootstrapMemberId } from '$lib/server/auth';
import { listMemberPasskeys } from '$lib/server/member-passkey-store';
import { listPasskeys } from '$lib/server/passkeys';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
  const member = locals.member;
  if (!member) error(403, t(locals.locale, 'error.forbidden'));
  const usesBootstrapAccount = member.id === bootstrapMemberId;
  return {
    usesBootstrapAccount,
    passkeys: usesBootstrapAccount
      ? await listPasskeys(locals.env.DB, url.origin)
      : await listMemberPasskeys(locals.env.DB, member.id, url.origin)
  };
};
