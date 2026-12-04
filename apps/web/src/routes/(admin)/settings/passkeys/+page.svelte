<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import { tick } from 'svelte';
  import {
    startAuthentication, startRegistration,
    type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON
  } from '@simplewebauthn/browser';
  import { formatDateTime, t } from '$lib/i18n';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import { passkeyError, passkeyRequest } from '$lib/ui/passkeys';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  let locale = $derived(data.locale);
  let password = $state('');
  let label = $state('');
  let pending = $state(false);
  let memberRegistration = $state.raw<PublicKeyCredentialCreationOptionsJSON>();
  let addButton: HTMLButtonElement | undefined;
  let feedback = $state<{ error?: string; success?: string }>({});
  let isLastMemberPasskey = $derived(!data.usesBootstrapAccount && data.passkeys.length === 1);

  type PasskeyChange = { action: 'add'; label: string } | { action: 'remove'; id: string };
  const memberCeremonyPath = '/settings/passkeys/member-ceremony';

  async function changeBootstrapPasskey(change: PasskeyChange) {
    const path = '/settings/passkeys/ceremony';
    if (change.action === 'remove') {
      await passkeyRequest(path, { step: 'remove', password, id: change.id });
      return;
    }
    const optionsJSON = await passkeyRequest<PublicKeyCredentialCreationOptionsJSON>(path, {
      step: 'options', password, label: change.label
    });
    const response = await startRegistration({ optionsJSON });
    await passkeyRequest(path, { step: 'verify', response });
  }

  async function changeMemberPasskey(change: PasskeyChange) {
    const authorization = await passkeyRequest<PublicKeyCredentialRequestOptionsJSON>(memberCeremonyPath, {
      step: 'authorize', ...change
    });
    const assertion = await startAuthentication({ optionsJSON: authorization });
    const approval = { step: 'approve', response: assertion };
    if (change.action === 'remove') {
      await passkeyRequest(memberCeremonyPath, approval);
      return;
    }
    return passkeyRequest<PublicKeyCredentialCreationOptionsJSON>(memberCeremonyPath, approval);
  }

  async function manage(event: MouseEvent | SubmitEvent) {
    event.preventDefault();
    const button = 'submitter' in event ? event.submitter : event.currentTarget;
    if (pending || !(button instanceof HTMLButtonElement)) return;
    const change: PasskeyChange = button.name === 'remove'
      ? { action: 'remove', id: button.value }
      : { action: 'add', label: label.trim() };
    if (change.action === 'remove' ? isLastMemberPasskey || memberRegistration : !change.label) return;
    pending = true;
    feedback = {};
    try {
      if (data.usesBootstrapAccount) {
        await changeBootstrapPasskey(change);
      } else if (memberRegistration) {
        const optionsJSON = memberRegistration;
        memberRegistration = undefined;
        const response = await startRegistration({ optionsJSON });
        await passkeyRequest(memberCeremonyPath, { step: 'register', response });
      } else {
        memberRegistration = await changeMemberPasskey(change);
        if (memberRegistration) return;
      }
      if (change.action === 'add') label = '';
      feedback = { success: change.action === 'add' ? 'passkeys.added' : 'passkeys.removed' };
      await invalidateAll();
    } catch (cause) {
      feedback = { error: passkeyError(cause) };
    } finally {
      password = '';
      pending = false;
      if (memberRegistration) {
        await tick();
        addButton?.focus();
      }
    }
  }
</script>

<svelte:head><title>{t(locale, 'passkeys.title')} · {t(locale, 'brand.name')}</title></svelte:head>
<header class="page-header">
  <div>
    <a href="/settings">{t(locale, 'settings.title')}</a>
    <h1>{t(locale, 'passkeys.title')}</h1>
    <p class="page-description">{t(locale, data.usesBootstrapAccount ? 'passkeys.description' : 'passkeys.memberDescription')}</p>
  </div>
</header>
<form class="panel form-panel stack-form" method="POST" onsubmit={manage} aria-busy={pending}>
  <FormFeedback {locale} {feedback} />
  {#if data.usesBootstrapAccount}
    <label class="field">
      <span>{t(locale, 'public.password')}</span>
      <input type="password" autocomplete="current-password" spellcheck="false" bind:value={password} required />
    </label>
  {/if}
  <label class="field">
    <span>{t(locale, 'passkeys.name')}</span>
    <input name="label" type="text" bind:value={label} maxlength="80" readonly={pending || !!memberRegistration} />
  </label>
  <div class="passkey-actions">
    <button class="button button-primary" type="submit" disabled={pending || !label.trim()} bind:this={addButton}
      onclick={data.usesBootstrapAccount ? undefined : manage}
      data-member-passkey-add={data.usesBootstrapAccount || memberRegistration ? undefined : ''}
      data-member-passkey-create={memberRegistration ? '' : undefined}>
      {t(locale, memberRegistration ? 'passkeys.create' : 'passkeys.add')}
    </button>
    {#if memberRegistration}
      <button class="button button-secondary" type="button" onclick={() => { memberRegistration = undefined; addButton?.focus(); }}>
        {t(locale, 'common.cancel')}
      </button>
    {/if}
  </div>
  {#if data.passkeys.length}
    <ul class="record-list">
      {#each data.passkeys as passkey (passkey.id)}
        {@const name = passkey.label ?? t(locale, 'passkeys.firstPasskey')}
        <li data-passkey-record>
          <div class="passkey-detail">
            <bdi class="record-name">{name}</bdi>
            <p class="table-secondary"><time datetime={new Date(passkey.createdAt).toISOString()}>
              {formatDateTime(locale, data.settings.timeZone, passkey.createdAt)}
            </time></p>
          </div>
          {#if !isLastMemberPasskey}
            <button class="button button-danger button-compact" type="submit" name="remove" value={passkey.id}
              disabled={pending || !!memberRegistration} onclick={data.usesBootstrapAccount ? undefined : manage}
              aria-label={t(locale, 'passkeys.removeNamed', { name })}
              data-member-passkey-remove={data.usesBootstrapAccount ? undefined : ''}>{t(locale, 'passkeys.remove')}</button>
          {/if}
        </li>
      {/each}
    </ul>
    {#if isLastMemberPasskey}
      <p class="table-secondary" data-member-passkey-last>{t(locale, 'passkeys.keepOne')}</p>
    {/if}
  {:else}
    <p>{t(locale, 'passkeys.empty')}</p>
  {/if}
</form>

<style>
  .passkey-actions { display: flex; flex-wrap: wrap; gap: 0.6rem; }
  .passkey-detail { min-inline-size: 0; overflow-wrap: anywhere; }
</style>
