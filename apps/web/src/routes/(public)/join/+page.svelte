<script lang="ts">
  import { startRegistration, type PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
  import { t } from '$lib/i18n';
  import AuthShell from '$lib/ui/AuthShell.svelte';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import { passkeyError, passkeyRequest } from '$lib/ui/passkeys';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  let code = $state('');
  let pending = $state(false);
  let error = $state<ReturnType<typeof passkeyError> | 'team.inviteUnavailable'>();

  async function join(event: SubmitEvent) {
    event.preventDefault();
    if (pending || !code.trim()) return;
    pending = true;
    error = undefined;
    const path = '/join/ceremony';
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
      error = !optionsReceived && message === 'passkeys.failed' ? 'team.inviteUnavailable' : message;
    } finally {
      pending = false;
    }
  }
</script>

<svelte:head>
  <title>{t(data.locale, 'team.join')} · {t(data.locale, 'brand.name')}</title>
</svelte:head>

<AuthShell locale={data.locale} title={t(data.locale, 'team.join')} description={t(data.locale, 'team.joinDescription')}
  languageReturnTo="/join">
  <form method="POST" class="stack-form" onsubmit={join}>
    <FormFeedback locale={data.locale} feedback={{ error }} />
    <label class="field">
      <span>{t(data.locale, 'team.inviteCode')}</span>
      <input id="invite-code" type="password" autocomplete="off" spellcheck="false" bind:value={code} required disabled={pending} />
    </label>
    <button class="button button-primary" type="submit" disabled={pending}>{t(data.locale, 'team.createPasskey')}</button>
  </form>
  <p class="login-link"><a href="/login">{t(data.locale, 'public.login')}</a></p>
</AuthShell>

<style>
  .login-link { margin-block-start: 0.85rem; }
</style>
