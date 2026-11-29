<script lang="ts">
  import { t } from '$lib/i18n';
  import AuthShell from '$lib/ui/AuthShell.svelte';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import PreferencesFields from '$lib/ui/PreferencesFields.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const keyCommand = "openssl rand -base64 32 | tr '+/' '-_' | tr -d '='";
</script>

<svelte:head>
  <title>{t(data.locale, 'public.setup')} · {t(data.locale, 'brand.name')}</title>
</svelte:head>

<AuthShell locale={data.locale} title={t(data.locale, 'public.setup')} description={t(data.locale, 'public.setupDescription')}>
  {#if data.setupAvailable}
    <form method="POST" class="stack-form">
      <FormFeedback locale={data.locale} feedback={form} />
      <label class="field">
        <span>{t(data.locale, 'public.token')}</span>
        <input name="setupToken" type="password" autocomplete="off" required />
      </label>
      <label class="field">
        <span>{t(data.locale, 'public.password')}</span>
        <input name="password" type="password" autocomplete="new-password" spellcheck="false"
          aria-describedby="setup-key-hint setup-key-command" required />
      </label>
      <div class="key-help">
        <small id="setup-key-hint">{t(data.locale, 'public.passwordHint')}</small>
        <code id="setup-key-command" aria-label={t(data.locale, 'public.keyCommand')}>{keyCommand}</code>
      </div>
      <div class="form-columns">
        <PreferencesFields locale={data.locale} timeZone={data.settings.timeZone}
          displayCurrency={data.settings.displayCurrency} showLanguage={false} />
      </div>
      <button class="button button-primary" type="submit">{t(data.locale, 'public.create')}</button>
    </form>
  {:else}
    <div class="setup-unavailable">
      <p class="feedback feedback-error" role="alert">{t(data.locale, 'error.setupUnavailable')}</p>
    </div>
  {/if}
</AuthShell>
