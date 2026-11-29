<script lang="ts">
  import { page } from '$app/state';
  import { isLocale, t } from '$lib/i18n';

  let locale = $derived(isLocale(page.data.locale) ? page.data.locale : 'en');
  let missing = $derived(page.status === 404);
</script>

<svelte:head>
  <title>{t(locale, missing ? 'error.notFound' : 'error.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<section class="error-panel panel">
  <div class="error-status">{page.status}</div>
  <h1>{t(locale, missing ? 'error.notFound' : 'error.title')}</h1>
  <p class="page-description">{t(locale, missing ? 'error.notFoundDescription' : 'error.general')}</p>
  <a class="button button-primary" href="/">{t(locale, 'nav.dashboard')}</a>
</section>
