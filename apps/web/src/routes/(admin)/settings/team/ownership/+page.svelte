<script lang="ts">
  import { startAuthentication, type PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
  import { invalidateAll } from '$app/navigation';
  import { tick } from 'svelte';
  import { formatDateTime, t } from '$lib/i18n';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import { createToken } from '../../../../../../../../packages/core/src/security.ts';
  import type { PageProps } from './$types';

  type Operation = { action: 'propose'; targetId: string } | { action: 'cancel' | 'accept'; transferId: string };

  let { data }: PageProps = $props();
  let locale = $derived(data.locale);
  let isCustodian = $derived(data.memberId === data.custodianId);
  let targetId = $state('');
  let selectedCandidate = $derived(data.candidates.find((candidate) => candidate.id === targetId));
  let dialog = $state<HTMLDialogElement>();
  let pendingHeading = $state<HTMLElement>();
  let approval = $state.raw<{ operation: Operation; recipient: string }>();
  let newAccessKey = $state<string>();
  let keySaved = $state(false);
  let working = $state(false);
  let approvalError = $state<string>();
  let feedback = $state<{ error?: string; success?: string }>();

  const actionLabels = { propose: 'ownership.propose', cancel: 'ownership.cancel', accept: 'ownership.accept' } as const;
  const errorKeys = new Set([
    'error.forbidden', 'error.invalidForm', 'error.rateLimited', 'ownership.unavailable',
    'passkeys.failed'
  ]);

  function memberName(id: string | null, name: string | null): string {
    return name ?? (id === null || id === 'bootstrap-owner' ? t(locale, 'team.bootstrapOwner') : id);
  }

  function clearKey() {
    newAccessKey = undefined;
    keySaved = false;
  }

  function resetDialog() {
    if (dialog?.open) return;
    approval = undefined;
    approvalError = undefined;
    clearKey();
  }

  async function openApproval(operation: Operation, recipient: string) {
    if (!dialog || dialog.open || approval || working) return;
    if (operation.action === 'accept') newAccessKey = createToken();
    approval = { operation, recipient };
    feedback = undefined;
    await tick();
    dialog.showModal();
  }

  async function requestCeremony<T>(body: Record<string, unknown>): Promise<T> {
    const response = await fetch('/settings/team/ownership/ceremony', {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (response.ok) return response.json();
    if (response.status === 409 || response.status === 410) throw new Error('ownership.unavailable');
    const failure: unknown = await response.json().catch(() => null);
    if (failure && typeof failure === 'object' && 'error' in failure
      && typeof failure.error === 'string' && errorKeys.has(failure.error)) throw new Error(failure.error);
    if (response.status === 403) throw new Error('error.forbidden');
    if (response.status === 429) throw new Error('error.rateLimited');
    throw new Error('passkeys.failed');
  }

  async function approve() {
    if (!approval || working || (approval.operation.action === 'accept' && (!newAccessKey || !keySaved))) return;
    const { operation } = approval;
    working = true;
    approvalError = undefined;
    try {
      const optionsJSON = await requestCeremony<PublicKeyCredentialRequestOptionsJSON>({ step: 'options', ...operation });
      const response = await startAuthentication({ optionsJSON });
      if (operation.action === 'accept') {
        if (!newAccessKey || !keySaved) return;
        await requestCeremony<{ ok: true }>({ step: 'verify', response, newAccessKey });
        clearKey();
        window.location.replace('/login');
        return;
      }
      await requestCeremony<{ ok: true }>({ step: 'verify', response });
      dialog?.close();
      targetId = '';
      feedback = { success: operation.action === 'propose' ? 'ownership.proposed' : 'ownership.canceled' };
      await invalidateAll();
      pendingHeading?.focus();
    } catch (cause) {
      const message = cause instanceof Error && errorKeys.has(cause.message) ? cause.message : 'passkeys.failed';
      if (dialog?.open) approvalError = message;
      else feedback = { error: 'ownership.unavailable' };
    } finally {
      working = false;
    }
  }
</script>

<svelte:head>
  <title>{t(locale, 'ownership.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<svelte:window onpagehide={clearKey} onpageshow={(event) => { if (event.persisted) dialog?.close(); }} />

<header class="page-header">
  <div>
    <a href="/settings/team">{t(locale, 'team.title')}</a>
    <h1>{t(locale, 'ownership.title')}</h1>
    <p class="page-description">{t(locale, 'ownership.description')}</p>
  </div>
</header>

<div class="ownership-sections">
  <FormFeedback {locale} {feedback} />

  <section class="panel form-panel" aria-labelledby="custodian-heading">
    <h2 id="custodian-heading">{t(locale, 'ownership.custodian')}</h2>
    <p><bdi class="record-name" data-ownership-custodian>{memberName(data.custodianId, data.custodianName)}</bdi></p>
    {#if !isCustodian}
      <p class="table-secondary">{t(locale, 'ownership.readOnly')}</p>
    {/if}
  </section>

  <section class="panel form-panel" aria-labelledby="ownership-pending-heading"
    data-ownership-pending data-transfer-id={data.pending?.id}>
    <h2 id="ownership-pending-heading" bind:this={pendingHeading} tabindex="-1">{t(locale, 'ownership.pending')}</h2>
    {#if data.pending}
      {@const pending = data.pending}
      <dl class="ownership-details">
        <div>
          <dt>{t(locale, 'ownership.from')}</dt>
          <dd><bdi>{memberName(pending.fromId, pending.fromName)}</bdi></dd>
        </div>
        <div>
          <dt>{t(locale, 'ownership.target')}</dt>
          <dd><bdi>{memberName(pending.targetId, pending.targetName)}</bdi></dd>
        </div>
        <div>
          <dt>{t(locale, 'settings.tokenExpires')}</dt>
          <dd><time datetime={new Date(pending.expiresAt).toISOString()}>
            {formatDateTime(locale, data.settings.timeZone, pending.expiresAt)}
          </time></dd>
        </div>
      </dl>
      {#if !data.canUsePasskey && (data.memberId === pending.fromId || data.memberId === pending.targetId)}
        <p class="table-secondary">{t(locale, 'ownership.needsPasskey')}</p>
        <a href="/settings/passkeys">{t(locale, 'passkeys.title')}</a>
      {:else if isCustodian && data.memberId === pending.fromId}
        <button type="button" class="button button-danger" data-ownership-action="cancel" disabled={!dialog || working}
          onclick={() => openApproval({ action: 'cancel', transferId: pending.id }, memberName(pending.targetId, pending.targetName))}>
          {t(locale, 'ownership.cancel')}
        </button>
      {:else if data.memberId === pending.targetId}
        <button type="button" class="button button-primary" data-ownership-action="accept" disabled={!dialog || working}
          onclick={() => openApproval({ action: 'accept', transferId: pending.id }, memberName(pending.targetId, pending.targetName))}>
          {t(locale, 'ownership.accept')}
        </button>
      {/if}
    {:else}
      <p class="table-secondary">{t(locale, 'ownership.noPending')}</p>
    {/if}
  </section>

  {#if isCustodian && !data.pending}
    <section class="panel form-panel" aria-labelledby="ownership-propose-heading">
      <h2 id="ownership-propose-heading">{t(locale, 'ownership.propose')}</h2>
      {#if !data.canUsePasskey}
        <p class="table-secondary">{t(locale, 'ownership.needsPasskey')}</p>
        <a href="/settings/passkeys">{t(locale, 'passkeys.title')}</a>
      {:else if data.candidates.length}
        <form class="stack-form" onsubmit={(event) => {
          event.preventDefault();
          if (selectedCandidate) {
            const { id, displayName } = selectedCandidate;
            void openApproval({ action: 'propose', targetId: id }, memberName(id, displayName));
          }
        }}>
          <label class="field">
            <span>{t(locale, 'ownership.target')}</span>
            <select data-ownership-target bind:value={targetId} required disabled={working}>
              <option value="" disabled>{t(locale, 'ownership.chooseTarget')}</option>
              {#each data.candidates as candidate (candidate.id)}
                <option value={candidate.id} dir="auto">{memberName(candidate.id, candidate.displayName)}</option>
              {/each}
            </select>
          </label>
          <button type="submit" class="button button-primary" data-ownership-action="propose" disabled={!dialog || working || !selectedCandidate}>
            {t(locale, 'ownership.propose')}
          </button>
        </form>
      {:else}
        <p class="table-secondary">{t(locale, 'ownership.noCandidates')}</p>
      {/if}
    </section>
  {/if}
</div>

<dialog class="approval" data-ownership-approval bind:this={dialog} aria-labelledby="ownership-approval-heading"
  aria-describedby="ownership-confirmation" onclose={resetDialog}
  oncancel={(event) => { if (working) event.preventDefault(); }}>
  {#if approval}
    {@const action = approval.operation.action}
    <div class="stack-form">
      <h2 id="ownership-approval-heading">{t(locale, actionLabels[action])}</h2>
      <dl class="ownership-details">
        <div>
          <dt>{t(locale, 'ownership.target')}</dt>
          <dd><bdi>{approval.recipient}</bdi></dd>
        </div>
      </dl>
      {#if action === 'accept'}
        <p id="ownership-confirmation">{t(locale, 'ownership.acceptConsequences')}</p>
        {#if newAccessKey}
          <div class="new-token">
            <strong>{t(locale, 'ownership.newAccessKey')}</strong>
            <code data-ownership-access-key dir="ltr">{newAccessKey}</code>
            <p>{t(locale, 'ownership.saveKey')}</p>
          </div>
          <label class="key-confirmation">
            <input type="checkbox" data-ownership-key-saved bind:checked={keySaved} disabled={working} />
            <span>{t(locale, 'ownership.keySaved')}</span>
          </label>
        {/if}
      {:else}
        <p id="ownership-confirmation">{t(locale, action === 'propose' ? 'ownership.proposeConfirmation' : 'ownership.cancelConfirmation')}</p>
      {/if}
      <FormFeedback {locale} feedback={{ error: approvalError }} />
      <div class="approval-buttons">
        <button type="button" class="button button-primary" data-ownership-approve onclick={approve}
          disabled={working || (action === 'accept' && (!newAccessKey || !keySaved))}>
          {t(locale, 'team.approvePasskey')}
        </button>
        <button type="button" class="button button-secondary" disabled={working} onclick={() => dialog?.close()}>
          {t(locale, 'common.cancel')}
        </button>
      </div>
    </div>
  {/if}
</dialog>

<style>
  .ownership-sections { display: grid; gap: 1rem; max-inline-size: 41rem; }
  .ownership-details { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 11rem), 1fr)); gap: 0.65rem 1rem; }
  .ownership-details dt { color: var(--muted); font-size: 0.8rem; }
  .ownership-details dd { margin: 0; }
  .ownership-sections, .approval { overflow-wrap: anywhere; }
  .new-token { margin-block-start: 0; }
  .new-token code { color: var(--text); user-select: all; }
  .key-confirmation { display: flex; align-items: baseline; gap: 0.45rem; }
  .approval-buttons { display: flex; flex-wrap: wrap; gap: 0.45rem; }
  .approval {
    inline-size: min(29rem, calc(100% - 2rem));
    max-block-size: calc(100% - 2rem);
    overflow: auto;
    margin: auto;
    padding: 1.25rem;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    color: var(--text);
    background: var(--surface);
  }
  .approval::backdrop { background: rgb(0 0 0 / 55%); }
</style>
