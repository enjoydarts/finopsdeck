<script lang="ts">
  import type { Snippet } from 'svelte';
  import { localeNames, locales, t, type Locale } from '$lib/i18n';

  let { locale, title, description, children }: {
    locale: Locale;
    title: string;
    description: string;
    children: Snippet;
  } = $props();
</script>

<div class="auth-shell">
  <section class="auth-intro" aria-label={t(locale, 'brand.name')}>
    <div class="brand">
      <span class="brand-mark" aria-hidden="true"><i></i><i></i><i></i></span>
      <span>{t(locale, 'brand.name')}</span>
    </div>
    <div class="auth-intro-body">
      <p>{t(locale, 'public.instance')}</p>
      <p>{t(locale, 'public.summary')}</p>
    </div>
    <div class="auth-decoration" aria-hidden="true"></div>
  </section>
  <section class="auth-form-panel">
    <form action="/language" method="POST" class="language-picker">
      <label class="visually-hidden" for="public-language">{t(locale, 'common.language')}</label>
      <select id="public-language" name="locale" value={locale}>
        {#each locales as language (language)}
          <option value={language} lang={language}>{localeNames[language]}</option>
        {/each}
      </select>
      <button type="submit" class="button button-secondary button-compact">
        {t(locale, 'public.localeSubmit')}
      </button>
    </form>
    <div class="auth-body">
      <h1>{title}</h1>
      <p class="page-description">{description}</p>
      {@render children()}
    </div>
  </section>
</div>
