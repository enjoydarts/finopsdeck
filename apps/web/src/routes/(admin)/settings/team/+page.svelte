<script lang="ts">
  import { enhance, type SubmitFunction } from '$app/forms';
  import { formatDateTime, t } from '$lib/i18n';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  let locale = $derived(data.locale);
  let pending = $state(false);
  const roleLabels = { owner: 'team.owner', admin: 'team.admin', viewer: 'team.viewer' } as const;

  const submit: SubmitFunction = ({ cancel }) => {
    if (pending) {
      cancel();
      return;
    }
    pending = true;
    return async ({ update }) => {
      try {
        await update();
      } finally {
        pending = false;
      }
    };
  };
</script>

<svelte:head>
  <title>{t(locale, 'team.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <a href="/settings">{t(locale, 'settings.title')}</a>
    <h1>{t(locale, 'team.title')}</h1>
    <p class="page-description">{t(locale, 'team.description')}</p>
  </div>
</header>

<div class="team-sections">
  <FormFeedback {locale} feedback={form} />

  <section class="panel form-panel" aria-labelledby="invite-heading">
    <h2 id="invite-heading">{t(locale, 'team.invite')}</h2>
    <form method="POST" action="?/invite" class="stack-form" {@attach (element) => enhance(element, submit).destroy}>
      <label class="field">
        <span>{t(locale, 'team.displayName')}</span>
        <input type="text" name="displayName" maxlength="80" required />
      </label>
      <label class="field">
        <span>{t(locale, 'team.role')}</span>
        <select name="role" aria-describedby="role-help">
          <option value="viewer">{t(locale, 'team.viewer')}</option>
          <option value="admin">{t(locale, 'team.admin')}</option>
        </select>
        <small id="role-help">{t(locale, 'team.roleHelp')}</small>
      </label>
      <div>
        <button class="button button-primary" type="submit" disabled={pending}>{t(locale, 'team.createInvite')}</button>
      </div>
    </form>

    {#if form?.code}
      <div class="new-token">
        <strong>{t(locale, 'team.inviteCode')}</strong>
        <code data-invite-code dir="ltr">{form.code}</code>
        <p>{t(locale, 'team.shareInvite', { url: data.joinUrl })}</p>
      </div>
    {/if}
  </section>

  <section class="panel form-panel" aria-labelledby="pending-heading">
    <h2 id="pending-heading">{t(locale, 'team.pending')}</h2>
    {#if data.invitations.length}
      <ul class="record-list token-list">
        {#each data.invitations as invitation (invitation.id)}
          <li>
            <div>
              <span class="record-name">{invitation.displayName}</span>
              <p class="table-secondary">{t(locale, roleLabels[invitation.role])}</p>
              <p class="table-secondary">
                {t(locale, 'settings.tokenExpires')}
                <time datetime={new Date(invitation.expiresAt).toISOString()}>
                  {formatDateTime(locale, data.settings.timeZone, invitation.expiresAt)}
                </time>
              </p>
            </div>
            <form method="POST" action="?/revoke" {@attach (element) => enhance(element, submit).destroy}>
              <input type="hidden" name="inviteId" value={invitation.id} />
              <button class="button button-danger button-compact" type="submit" disabled={pending}>
                {t(locale, 'team.revoke')}
                <span class="visually-hidden">{invitation.displayName}</span>
              </button>
            </form>
          </li>
        {/each}
      </ul>
    {:else}
      <p class="table-secondary">{t(locale, 'team.noInvites')}</p>
    {/if}
  </section>

  <section class="panel form-panel" aria-labelledby="members-heading">
    <h2 id="members-heading">{t(locale, 'team.members')}</h2>
    <ul class="record-list token-list">
      {#each data.members as member (member.id)}
        <li>
          <div>
            <span class="record-name">{member.displayName ?? t(locale, roleLabels[member.role])}</span>
            {#if member.displayName}
              <p class="table-secondary">{t(locale, roleLabels[member.role])}</p>
            {/if}
          </div>
          <span class="table-secondary">{t(locale, member.status === 'active' ? 'team.active' : 'team.suspended')}</span>
        </li>
      {/each}
    </ul>
  </section>
</div>

<style>
  .team-sections { display: grid; gap: 1rem; max-inline-size: 41rem; }
  .record-list li > div, .new-token { overflow-wrap: anywhere; }
  [data-invite-code] { color: var(--text); user-select: all; }
</style>
