import { preferenceCodes, preferredTimeZone } from '$lib/ui/preference-options';
import { readForm } from '$lib/server/forms';
import { fail } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { bootstrapMemberId, findInstallationAuthority, persistLocale } from '$lib/server/auth';
import { validatePreferences } from '../../../../../../packages/core/src/preferences.ts';
import { createToken, digestToken } from '../../../../../../packages/core/src/security.ts';

export const load: PageServerLoad = async ({ locals }) => {
  const canManageTokens = locals.member?.role === 'owner';
  const usesBootstrapAccount = locals.member?.id===bootstrapMemberId &&
    (await findInstallationAuthority(locals.env.DB))?.ownerId===bootstrapMemberId;
  return {
    ...preferenceCodes(locals.settings.timeZone, locals.settings.displayCurrency),
    canManageTokens,
    canManageTeam: locals.member?.role === 'owner',
    canManageWorkspace: canManageTokens || locals.member?.role === 'admin',
    usesBootstrapAccount,
    tokens: canManageTokens ? (await locals.env.DB.prepare(`
      SELECT id, label, expires_at AS expiresAt FROM access_tokens WHERE expires_at > ? ORDER BY created_at DESC LIMIT 25
    `).bind(Date.now()).all<{ id: string; label: string; expiresAt: number }>()).results : []
  };
};

export const actions: Actions = {
  save: async ({ request, locals, cookies, url }) => {
    const member = locals.member;
    if (!member) return fail(403, { error: 'error.forbidden' as const });
    const form = await readForm(request, locals.locale);
    const settings = validatePreferences(form.get('locale'), form.get('timeZone'), form.get('displayCurrency'));
    if (!settings || !settings.locale) return fail(400, { error: 'error.invalidForm' as const });
    settings.timeZone = preferredTimeZone(settings.timeZone);
    const bootstrap = member.id === bootstrapMemberId;
    const db = locals.env.DB;
    const personal = db.prepare(`UPDATE workspace_members SET locale=?,time_zone=?,display_currency=? WHERE id=? AND status='active'`)
      .bind(settings.locale,settings.timeZone,settings.displayCurrency,member.id);
    // Preserve the first-release admin defaults until installation authority first moves.
    const [saved] = await db.batch(bootstrap ? [personal,db.prepare(`UPDATE admin
      SET locale=?,time_zone=?,display_currency=? WHERE id=1
      AND EXISTS (SELECT 1 FROM workspace_installation_authority WHERE id=1 AND generation=0 AND owner_id=?)
      AND changes()=1`).bind(settings.locale,settings.timeZone,settings.displayCurrency,member.id)] : [personal]);
    if (saved.meta.changes!==1) return fail(403, { error: 'error.forbidden' as const });
    if (bootstrap) persistLocale(cookies, settings.locale, url.protocol === 'https:');
    locals.locale = settings.locale;
    locals.settings = settings;
    return { success: 'settings.saved' as const };
  },
  createToken: async ({ request, locals }) => {
    const form = await readForm(request, locals.locale);
    const label = form.get('label');
    const expires = form.get('days') ?? '30';
    if (typeof label !== 'string' || !label.trim() || label.trim().length > 80 ||
      typeof expires !== 'string' || !/^\d{1,3}$/.test(expires) || Number(expires) < 1 || Number(expires) > 365) {
      return fail(400, { error: 'error.invalidForm' as const });
    }
    const token = createToken();
    const now = Date.now();
    const created = await locals.env.DB.prepare(`
      INSERT INTO access_tokens (id, token_hash, label, scope, expires_at, created_at)
      SELECT ?, ?, ?, 'read', ?, ? WHERE (SELECT COUNT(*) FROM access_tokens WHERE expires_at > ?) < 25
    `).bind(crypto.randomUUID(), await digestToken(token), label.trim(), now + Number(expires) * 86_400_000, new Date(now).toISOString(), now).run();
    if (!created.meta.changes) return fail(429, { error: 'error.rateLimited' as const });
    return { success: 'settings.tokenCreated' as const, token };
  },
  revokeToken: async ({ request, locals }) => {
    const id = (await readForm(request, locals.locale)).get('tokenId');
    if (typeof id !== 'string') return fail(400, { error: 'error.invalidForm' as const });
    await locals.env.DB.prepare('DELETE FROM access_tokens WHERE id = ?').bind(id).run();
    return { success: 'settings.tokenRevoked' as const };
  }
};
