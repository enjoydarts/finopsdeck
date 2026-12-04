<script lang="ts">
  import { startAuthentication, type PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
  import { invalidateAll } from '$app/navigation';
  import { tick } from 'svelte';
  import { formatDateTime, t } from '$lib/i18n';
  import type { RecoveryOperation } from '$lib/server/workspace-passkey-recovery';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  let locale = $derived(data.locale);
  let approvalDialog = $state<HTMLDialogElement>();
  let approval = $state.raw<{ operation: RecoveryOperation; name: string }>();
  let approving = $state(false);
  let updating = $state(false);
  let approvalError = $state<string>();
  let feedback = $state<{ error?: string; success?: string }>();
  let code = $state<string>();
  let codeHeading = $state<HTMLElement>();
  let pendingHeading = $state<HTMLElement>();
  let accessKeyInput = $state<HTMLInputElement>();
  let canApprove = $derived(data.canUsePasskey || data.canUseAccessKey);
  const roleLabels = { owner: 'team.owner', admin: 'team.admin', viewer: 'team.viewer' } as const;
  const approvalErrors = new Set([
    'error.rateLimited', 'error.forbidden', 'error.incorrectPassword', 'error.invalidForm',
    'passkeys.failed', 'team.changeUnavailable'
  ]);

  function clearCode() {
    code = undefined;
  }

  async function openApproval(operation: RecoveryOperation, name: string) {
    if (!approvalDialog || approvalDialog.open || approval || updating) return;
    approval = { operation, name };
    approvalError = undefined;
    feedback = undefined;
    clearCode();
    await tick();
    approvalDialog.showModal();
  }

  function clearApproval() {
    approval = undefined;
    approvalError = undefined;
    if (accessKeyInput) accessKeyInput.value = '';
  }

  async function requestApproval<T>(body: Record<string, unknown>): Promise<T> {
    const response = await fetch('/settings/team/recovery/approval', {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (response.ok) return response.json();
    const failure: unknown = await response.json().catch(() => null);
    if (failure && typeof failure === 'object' && 'error' in failure
      && typeof failure.error === 'string' && approvalErrors.has(failure.error)) throw new Error(failure.error);
    if (response.status === 429) throw new Error('error.rateLimited');
    throw new Error('passkeys.failed');
  }

  type ApprovalResult = { ok: true; code?: string };

  async function approve(method: 'passkey' | 'accessKey') {
    if (!approval || approving || (method === 'accessKey' && !accessKeyInput)) return;
    const { operation } = approval;
    approving = true;
    approvalError = undefined;
    let result: ApprovalResult;
    try {
      if (method === 'accessKey' && accessKeyInput) {
        const password = accessKeyInput.value;
        accessKeyInput.value = '';
        result = await requestApproval<ApprovalResult>({ step: 'accessKey', operation, password });
      } else {
        const optionsJSON = await requestApproval<PublicKeyCredentialRequestOptionsJSON>({ step: 'options', operation });
        const response = await startAuthentication({ optionsJSON });
        result = await requestApproval<ApprovalResult>({ step: 'verify', response });
      }
    } catch (cause) {
      approvalError = cause instanceof Error && approvalErrors.has(cause.message) ? cause.message : 'passkeys.failed';
      return;
    } finally {
      approving = false;
    }

    updating = true;
    approvalDialog?.close();
    code = result.code;
    if (operation.action === 'revoke') feedback = { success: 'recovery.revoked' };
    await tick();
    codeHeading?.focus();
    try {
      await invalidateAll();
      if (operation.action === 'revoke') pendingHeading?.focus();
    } catch {
      feedback = { error: 'team.changeUnavailable' };
    } finally {
      updating = false;
    }
  }
</script>

<svelte:head>
  <title>{t(locale, 'recovery.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<svelte:window onpagehide={clearCode} onpageshow={(event) => { if (event.persisted) clearCode(); }} />

<header class="page-header">
  <div>
    <a href="/settings/team">{t(locale, 'team.title')}</a>
    <h1>{t(locale, 'recovery.title')}</h1>
    <p class="page-description">{t(locale, 'recovery.description')}</p>
  </div>
</header>

<div class="recovery-sections">
  <FormFeedback {locale} {feedback} />
  {#if code}
    <section class="new-token" aria-labelledby="recovery-code-heading">
      <h2 id="recovery-code-heading" bind:this={codeHeading} tabindex="-1">{t(locale, 'recovery.code')}</h2>
      <code data-recovery-code dir="ltr">{code}</code>
      <p>{t(locale, 'recovery.share')}</p>
      <a data-recovery-url href={data.recoverUrl}><bdi>{data.recoverUrl}</bdi></a>
    </section>
  {/if}

  <section class="panel form-panel" aria-labelledby="recovery-members-heading">
    <h2 id="recovery-members-heading">{t(locale, 'recovery.eligible')}</h2>
    {#if data.members.length}
      <ul class="record-list token-list">
        {#each data.members as member (member.id)}
          {@const name = member.displayName ?? member.id}
          <li data-recovery-member={member.id}>
            <div>
              <bdi class="record-name">{name}</bdi>
              <p class="table-secondary">{t(locale, roleLabels[member.role])}</p>
            </div>
            <button class="button button-secondary button-compact" type="button" data-recovery-action="issue"
              onclick={() => openApproval({ action: 'issue', targetId: member.id, recoveryId: null }, name)}
                disabled={!approvalDialog || updating || !canApprove}>
              {t(locale, 'recovery.issue')} <span class="visually-hidden"><bdi>{name}</bdi></span>
            </button>
          </li>
        {/each}
      </ul>
    {:else}
      <p class="table-secondary">{t(locale, 'recovery.noMembers')}</p>
    {/if}
  </section>

  <section class="panel form-panel" aria-labelledby="recovery-pending-heading">
    <h2 id="recovery-pending-heading" bind:this={pendingHeading} tabindex="-1">{t(locale, 'recovery.pending')}</h2>
    {#if data.requests.length}
      <ul class="record-list token-list">
        {#each data.requests as request (request.id)}
          {@const name = request.displayName ?? request.memberId}
          <li data-recovery-request={request.id}>
            <div>
              <bdi class="record-name">{name}</bdi>
              <p class="table-secondary">
                {t(locale, 'settings.tokenExpires')}
                <time datetime={new Date(request.expiresAt).toISOString()}>
                  {formatDateTime(locale, data.settings.timeZone, request.expiresAt)}
                </time>
              </p>
            </div>
            {#if request.memberId !== data.ownerId}
              <button class="button button-danger button-compact" type="button" data-recovery-action="revoke"
                onclick={() => openApproval({ action: 'revoke', targetId: request.memberId, recoveryId: request.id }, name)}
                disabled={!approvalDialog || updating || !canApprove}>
                {t(locale, 'recovery.revoke')} <span class="visually-hidden"><bdi>{name}</bdi></span>
              </button>
            {/if}
          </li>
        {/each}
      </ul>
    {:else}
      <p class="table-secondary">{t(locale, 'recovery.noPending')}</p>
    {/if}
  </section>
</div>

<dialog class="approval" data-recovery-approval bind:this={approvalDialog} aria-labelledby="recovery-approval-heading"
  aria-describedby="recovery-approval-purpose" onclose={clearApproval}
  oncancel={(event) => { if (approving) event.preventDefault(); }}>
  <div class="stack-form">
    <h2 id="recovery-approval-heading">{t(locale, 'recovery.approvalTitle')}</h2>
    {#if approval}
      <p id="recovery-approval-purpose">
        {t(locale, approval.operation.action === 'issue' ? 'recovery.approveIssue' : 'recovery.approveRevoke', { name: approval.name })}
      </p>
      <FormFeedback {locale} feedback={{ error: approvalError }} />
      {#if data.canUsePasskey}
        <button class="button button-primary" type="button" data-recovery-approve="passkey" disabled={approving}
          onclick={() => approve('passkey')}>{t(locale, 'team.approvePasskey')}</button>
      {/if}
      {#if data.canUseAccessKey}
        <form method="dialog" class="stack-form" onsubmit={(event) => { event.preventDefault(); void approve('accessKey'); }}>
          <label class="field">
            <span>{t(locale, 'public.password')}</span>
            <input data-recovery-access-key bind:this={accessKeyInput} type="password" autocomplete="current-password"
              spellcheck="false" required disabled={approving} />
          </label>
          <button class={['button', data.canUsePasskey ? 'button-secondary' : 'button-primary']} type="submit"
            data-recovery-approve="accessKey" disabled={approving}>{t(locale, 'team.approveAccessKey')}</button>
        </form>
      {/if}
    {/if}
    <button class="button button-secondary" type="button" disabled={approving}
      onclick={() => approvalDialog?.close()}>{t(locale, 'common.cancel')}</button>
  </div>
</dialog>

<style>
  .recovery-sections { display: grid; gap: 1rem; max-inline-size: 41rem; }
  .record-list li > div, .new-token { overflow-wrap: anywhere; }
  .new-token { margin-block-start: 0; }
  .new-token h2 { font-size: 1rem; }
  .new-token a { justify-self: start; }
  [data-recovery-code] { color: var(--text); user-select: all; }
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
</style>
