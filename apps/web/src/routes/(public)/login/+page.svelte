<script lang="ts">
  import { startAuthentication, type PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
  import { t } from '$lib/i18n';
  import AuthShell from '$lib/ui/AuthShell.svelte';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import { passkeyError, passkeyRequest } from '$lib/ui/passkeys';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  let pending = $state(false);
  let error = $state<ReturnType<typeof passkeyError>>();
  async function usePasskey() {
    if (pending) return;
    pending = true;
    error = undefined;
    try {
      const path = '/login/passkey';
      const optionsJSON = await passkeyRequest<PublicKeyCredentialRequestOptionsJSON>(path, { step: 'options' });
      const response = await startAuthentication({ optionsJSON });
      await passkeyRequest(path, { step: 'verify', response });
      window.location.assign('/');
    } catch (cause) {
      error = passkeyError(cause);
    } finally {
      pending = false;
    }
  }
</script>

<svelte:head>
  <title>{t(data.locale, 'public.login')} · {t(data.locale, 'brand.name')}</title>
</svelte:head>

{#snippet accessKeyForm()}
  <form method="POST" class="stack-form">
    <FormFeedback locale={data.locale} feedback={form} />
    <label class="field">
      <span>{t(data.locale, 'public.password')}</span>
      <input name="password" type="password" autocomplete="current-password" spellcheck="false" required />
    </label>
    <button class="button button-primary" type="submit">{t(data.locale, 'public.login')}</button>
  </form>
{/snippet}

<AuthShell locale={data.locale} title={t(data.locale, 'public.login')} description={t(data.locale, 'public.loginDescription')}>
  {#if data.passkeyAvailable}
    <div class="stack-form">
      <button class="button button-primary" type="button" onclick={usePasskey} disabled={pending}>{t(data.locale, 'passkeys.signIn')}</button>
      <FormFeedback locale={data.locale} feedback={{ error }} />
      <details open={!!form?.error}>
        <summary>{t(data.locale, 'passkeys.recovery')}</summary>
        {@render accessKeyForm()}
      </details>
    </div>
  {:else}
    {@render accessKeyForm()}
  {/if}
  <div class="sign-in-links">
    <a href="/join">{t(data.locale, 'team.useInvitation')}</a>
    <a href="/recover">{t(data.locale, 'recovery.recoverAccount')}</a>
  </div>
</AuthShell>

<style>
  .sign-in-links { display: flex; flex-wrap: wrap; gap: 0.45rem 1rem; margin-block-start: 0.85rem; }
</style>
