<script lang="ts">
  import { startAuthentication, type PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
  import { enhance, type SubmitFunction } from '$app/forms';
  import { goto, invalidateAll } from '$app/navigation';
  import { tick } from 'svelte';
  import { formatDateTime, t } from '$lib/i18n';
  import type { MemberChange } from '$lib/server/workspace-member-administration';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import type { PageProps } from './$types';

  type Member = PageProps['data']['members'][number];
  type Role = Member['role'];
  type Approval = { change: MemberChange; name: string };

  let { data, form }: PageProps = $props();
  let locale = $derived(data.locale);
  let pending = $state(false);
  let roleSelections = $state<Record<string, Role>>({});
  let approvalDialog = $state<HTMLDialogElement>();
  let accessKeyInput = $state<HTMLInputElement>();
  let approval = $state.raw<Approval>();
  let approving = $state(false);
  let approvalError = $state<string>();
  let changeSaved = $state(false);
  const roleLabels = { owner: 'team.owner', admin: 'team.admin', viewer: 'team.viewer' } as const;
  const approvalErrors = new Set([
    'error.rateLimited', 'error.forbidden', 'error.incorrectPassword', 'error.invalidForm',
    'passkeys.failed', 'team.changeUnavailable'
  ]);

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

  async function openApproval(member: Member, action: MemberChange['action'], role: Role | null = null) {
    if (!approvalDialog || approvalDialog.open || pending) return;
    approval = {
      name: member.displayName ?? member.id,
      change: { memberId: member.id, action, role, expectedRole: member.role, expectedStatus: member.status }
    };
    approvalError = undefined;
    changeSaved = false;
    await tick();
    approvalDialog?.showModal();
  }

  function clearApproval() {
    if (approvalDialog?.open) return;
    approval = undefined;
    approvalError = undefined;
    if (accessKeyInput) accessKeyInput.value = '';
  }

  async function requestApproval<T>(body: Record<string, unknown>): Promise<T> {
    const response = await fetch('/settings/team/reauth', {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (response.ok) return response.json();
    const failure = await response.json().catch(() => null);
    if (failure && typeof failure === 'object' && 'error' in failure
      && typeof failure.error === 'string' && approvalErrors.has(failure.error)) throw new Error(failure.error);
    if (response.status === 403) throw new Error('error.forbidden');
    if (response.status === 429) throw new Error('error.rateLimited');
    throw new Error('passkeys.failed');
  }

  async function approve(method: 'passkey' | 'accessKey') {
    if (!approval || approving || (method === 'accessKey' && !accessKeyInput)) return;
    const { change } = approval;
    approving = true;
    approvalError = undefined;
    try {
      if (method === 'accessKey' && accessKeyInput) {
        const password = accessKeyInput.value;
        accessKeyInput.value = '';
        await requestApproval({ step: 'accessKey', change, password });
      } else {
        const optionsJSON = await requestApproval<PublicKeyCredentialRequestOptionsJSON>({ step: 'options', change });
        const response = await startAuthentication({ optionsJSON });
        await requestApproval({ step: 'verify', response });
      }
    } catch (cause) {
      approvalError = cause instanceof Error && approvalErrors.has(cause.message) ? cause.message : 'passkeys.failed';
      return;
    } finally {
      approving = false;
    }

    approvalDialog?.close();
    clearApproval();
    roleSelections = {};
    changeSaved = true;
    if (change.memberId === data.actorId) {
      await goto(change.action === 'suspend' ? '/login' : '/settings', { invalidateAll: true });
      return;
    }
    await invalidateAll();
  }
</script>

<svelte:head>
  <title>{t(locale, 'team.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <a href="/settings">{t(locale, 'settings.title')}</a>
    <h1>{t(locale, 'team.title')}</h1>
    <p class="page-description">{t(locale, 'team.description')}</p>
    <div class="team-links">
      <a href="/settings/team/ownership">{t(locale, 'ownership.title')}</a>
      <a href="/settings/team/audit">{t(locale, 'team.auditTitle')}</a>
      <a href="/settings/team/recovery">{t(locale, 'recovery.title')}</a>
    </div>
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
    <FormFeedback {locale} feedback={changeSaved ? { success: 'team.changeSaved' } : null} />
    <ul class="record-list token-list">
      {#each data.members as member (member.id)}
        {@const name = member.displayName ?? (member.manageable ? member.id : t(locale, 'team.bootstrapOwner'))}
        {@const selectedRole = roleSelections[member.id] ?? member.role}
        <li data-team-member={member.id}>
          <div>
            <span class="record-name"><bdi>{name}</bdi></span>
            <p class="table-secondary">{t(locale, roleLabels[member.role])} · {t(locale, member.status === 'active' ? 'team.active' : 'team.suspended')}</p>
          </div>
          {#if member.manageable}
            <div class="member-actions">
              {#if member.status === 'active'}
                <select data-team-role aria-label={t(locale, 'team.roleFor', { name })} value={selectedRole}
                  onchange={(event) => roleSelections[member.id] = event.currentTarget.value as Role}
                  disabled={!approvalDialog || pending}>
                  {#each Object.entries(roleLabels) as [role, label] (role)}
                    <option value={role}>{t(locale, label)}</option>
                  {/each}
                </select>
                <button type="button" class="button button-secondary button-compact" data-team-change="role"
                  disabled={!approvalDialog || pending || selectedRole === member.role}
                  onclick={() => openApproval(member, 'role', selectedRole)}>
                  {t(locale, 'team.changeRole')} <span class="visually-hidden"><bdi>{name}</bdi></span>
                </button>
                <button type="button" class="button button-danger button-compact" data-team-change="suspend"
                  disabled={!approvalDialog || pending} onclick={() => openApproval(member, 'suspend')}>
                  {t(locale, 'team.suspend')} <span class="visually-hidden"><bdi>{name}</bdi></span>
                </button>
              {:else}
                <button type="button" class="button button-secondary button-compact" data-team-change="resume"
                  disabled={!approvalDialog || pending} onclick={() => openApproval(member, 'resume')}>
                  {t(locale, 'team.resume')} <span class="visually-hidden"><bdi>{name}</bdi></span>
                </button>
              {/if}
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  </section>
</div>

<dialog class="approval" data-team-approval bind:this={approvalDialog} aria-labelledby="team-approval-heading"
  aria-describedby="team-approval-purpose" onclose={clearApproval}
  oncancel={(event) => { if (approving) event.preventDefault(); }}>
  <div class="stack-form">
    <h2 id="team-approval-heading">{t(locale, 'team.approvalTitle')}</h2>
    {#if approval}
      <p id="team-approval-purpose">
        {#if approval.change.action === 'role' && approval.change.role}
          {t(locale, 'team.approveRole', { name: approval.name, role: t(locale, roleLabels[approval.change.role]) })}
        {:else if approval.change.action === 'suspend'}
          {t(locale, 'team.approveSuspend', { name: approval.name })}
        {:else}
          {t(locale, 'team.approveResume', { name: approval.name })}
        {/if}
      </p>
      <FormFeedback {locale} feedback={{ error: approvalError }} />
      {#if data.canUsePasskey}
        <button type="button" class="button button-primary" data-team-approve="passkey" disabled={approving}
          onclick={() => approve('passkey')}>{t(locale, 'team.approvePasskey')}</button>
      {/if}
      {#if data.canUseAccessKey}
        <form method="dialog" class="stack-form" onsubmit={(event) => { event.preventDefault(); void approve('accessKey'); }}>
          <label class="field">
            <span>{t(locale, 'public.password')}</span>
            <input data-team-access-key bind:this={accessKeyInput} type="password" autocomplete="current-password"
              spellcheck="false" required disabled={approving} />
          </label>
          <button type="submit" class={['button', data.canUsePasskey ? 'button-secondary' : 'button-primary']}
            data-team-approve="accessKey" disabled={approving}>
            {t(locale, 'team.approveAccessKey')}
          </button>
        </form>
      {/if}
    {/if}
    <button type="button" class="button button-secondary" data-team-cancel disabled={approving}
      onclick={() => approvalDialog?.close()}>{t(locale, 'common.cancel')}</button>
  </div>
</dialog>

<style>
  .team-sections { display: grid; gap: 1rem; max-inline-size: 41rem; }
  .record-list li > div, .new-token { overflow-wrap: anywhere; }
  .team-links { display: flex; flex-wrap: wrap; gap: 0.45rem 1rem; margin-block-start: 0.55rem; }
  .member-actions { display: flex; flex-wrap: wrap; gap: 0.45rem; align-items: center; }
  .member-actions select {
    min-block-size: 36px;
    min-inline-size: 0;
    max-inline-size: 100%;
    padding: 0.4rem 0.55rem;
    border: 1px solid var(--border-strong);
    border-radius: 8px;
    color: var(--text);
    background: var(--surface);
    font-size: 0.84rem;
  }
  .approval {
    inline-size: min(27rem, calc(100% - 2rem));
    max-block-size: calc(100% - 2rem);
    overflow: auto;
    margin: auto;
    padding: 1.25rem;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    color: var(--text);
    background: var(--surface);
    overflow-wrap: anywhere;
  }
  .approval::backdrop { background: rgb(0 0 0 / 55%); }
  [data-invite-code] { color: var(--text); user-select: all; }
</style>
