import { error } from '@sveltejs/kit';
import { t } from '$lib/i18n';
import { bootstrapMemberId } from '$lib/server/auth';
import { listWorkspaceAudit } from '$lib/server/workspace-member-administration';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
  const actor = locals.member;
  if (actor?.role !== 'owner') error(403, t(locals.locale, 'error.forbidden'));
  const cursor = url.searchParams.get('cursor');
  const { events, nextCursor } = await listWorkspaceAudit(locals.env.DB, actor.id, cursor);
  return {
    events: events.map((event) => ({
      ...event,
      actorName: event.actorName ?? (event.actorId===bootstrapMemberId ? t(locals.locale,'team.bootstrapOwner') : null),
      targetName: event.targetName ?? (event.targetId===bootstrapMemberId ? t(locals.locale,'team.bootstrapOwner') : null)
    })),
    nextCursor,
    hasCursor: cursor !== null
  };
};
