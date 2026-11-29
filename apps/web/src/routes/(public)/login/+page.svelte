<script lang="ts">
  import { t } from '$lib/i18n';
  import AuthShell from '$lib/ui/AuthShell.svelte';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
</script>

<svelte:head>
  <title>{t(data.locale, 'public.login')} · {t(data.locale, 'brand.name')}</title>
</svelte:head>

<AuthShell locale={data.locale} title={t(data.locale, 'public.login')} description={t(data.locale, 'public.loginDescription')}>
  <form method="POST" class="stack-form">
    <FormFeedback locale={data.locale} feedback={form} />
    <label class="field">
      <span>{t(data.locale, 'public.password')}</span>
      <input name="password" type="password" autocomplete="current-password" spellcheck="false" required />
    </label>
    <button class="button button-primary" type="submit">{t(data.locale, 'public.login')}</button>
  </form>
</AuthShell>
