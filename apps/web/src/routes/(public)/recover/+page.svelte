<script lang="ts">
  import { startRegistration, type PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
  import { t } from '$lib/i18n';
  import AuthShell from '$lib/ui/AuthShell.svelte';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import { passkeyError, passkeyRequest } from '$lib/ui/passkeys';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  let locale = $derived(data.locale);
  let code = $state('');
  let pending = $state(false);
  let error = $state<ReturnType<typeof passkeyError> | 'recovery.unavailable'>();

  async function recover(event: SubmitEvent) {
    event.preventDefault();
    if (pending || !code.trim()) return;
    pending = true;
    error = undefined;
    const path = '/recover/ceremony';
    let optionsReceived = false;
    try {
      const optionsJSON = await passkeyRequest<PublicKeyCredentialCreationOptionsJSON>(path, { step: 'options', code: code.trim() });
      optionsReceived = true;
      const response = await startRegistration({ optionsJSON });
      await passkeyRequest(path, { step: 'verify', response });
      code = '';
      window.location.assign('/');
    } catch (cause) {
      const message = passkeyError(cause);
      error = !optionsReceived && message === 'passkeys.failed' ? 'recovery.unavailable' : message;
    } finally {
      pending = false;
    }
  }
</script>

<svelte:head>
  <title>{t(locale, 'recovery.recoverAccount')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<svelte:window onpagehide={() => { code = ''; }} onpageshow={(event) => { if (event.persisted) code = ''; }} />

<AuthShell {locale} title={t(locale, 'recovery.recoverAccount')} description={t(locale, 'recovery.publicDescription')}
  languageReturnTo="/recover">
  <form method="POST" class="stack-form" onsubmit={recover} aria-busy={pending}>
    <FormFeedback {locale} feedback={{ error }} />
    <label class="field">
      <span>{t(locale, 'recovery.code')}</span>
      <input id="recovery-code" type="password" autocomplete="off" autocapitalize="off" spellcheck="false"
        dir="ltr" bind:value={code} required disabled={pending} />
    </label>
    <button class="button button-primary" type="submit" data-recovery-submit disabled={pending}>
      {t(locale, 'team.createPasskey')}
    </button>
  </form>
  <p class="login-link"><a href="/login">{t(locale, 'public.login')}</a></p>
</AuthShell>

<style>
  .login-link { margin-block-start: 0.85rem; }
</style>
