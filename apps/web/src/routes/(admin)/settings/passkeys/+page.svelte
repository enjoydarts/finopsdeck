<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import { startRegistration, type PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
  import { formatDateTime, t } from '$lib/i18n';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import { passkeyError, passkeyRequest } from '$lib/ui/passkeys';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  let locale = $derived(data.locale);
  let password = $state('');
  let label = $state('');
  let pending = $state(false);
  let feedback = $state<{ error?: string; success?: string }>({});

  async function manage(event: SubmitEvent) {
    event.preventDefault();
    if (pending || !(event.submitter instanceof HTMLButtonElement)) return;
    pending = true;
    feedback = {};
    const path = '/settings/passkeys/ceremony';
    try {
      if (event.submitter.name === 'remove') {
        await passkeyRequest(path, { step: 'remove', password, id: event.submitter.value });
        feedback = { success: 'passkeys.removed' };
      } else {
        const optionsJSON = await passkeyRequest<PublicKeyCredentialCreationOptionsJSON>(path, { step: 'options', password, label });
        const response = await startRegistration({ optionsJSON });
        await passkeyRequest(path, { step: 'verify', response });
        label = '';
        feedback = { success: 'passkeys.added' };
      }
      await invalidateAll();
    } catch (cause) {
      feedback = { error: passkeyError(cause) };
    } finally {
      password = '';
      pending = false;
    }
  }
</script>

<svelte:head><title>{t(locale, 'passkeys.title')} · {t(locale, 'brand.name')}</title></svelte:head>
<header class="page-header">
  <div>
    <a href="/settings">{t(locale, 'settings.title')}</a>
    <h1>{t(locale, 'passkeys.title')}</h1>
    <p class="page-description">{t(locale, 'passkeys.description')}</p>
  </div>
</header>
<form class="panel form-panel stack-form" method="POST" onsubmit={manage}>
  <FormFeedback {locale} {feedback} />
  <label class="field">
    <span>{t(locale, 'public.password')}</span>
    <input type="password" autocomplete="current-password" spellcheck="false" bind:value={password} required />
  </label>
  <label class="field">
    <span>{t(locale, 'passkeys.name')}</span>
    <input type="text" bind:value={label} maxlength="80" />
  </label>
  <div><button class="button button-primary" type="submit" disabled={pending || !label.trim()}>{t(locale, 'passkeys.add')}</button></div>
  {#if data.passkeys.length}
    <ul class="record-list">
      {#each data.passkeys as passkey (passkey.id)}
        <li>
          <div>
            <span class="record-name">{passkey.label}</span>
            <p class="table-secondary"><time datetime={new Date(passkey.createdAt).toISOString()}>
              {formatDateTime(locale, data.settings.timeZone, passkey.createdAt)}
            </time></p>
          </div>
          <button class="button button-danger button-compact" type="submit" name="remove" value={passkey.id} disabled={pending}>
            {t(locale, 'passkeys.remove')}
          </button>
        </li>
      {/each}
    </ul>
  {:else}
    <p>{t(locale, 'passkeys.empty')}</p>
  {/if}
</form>
