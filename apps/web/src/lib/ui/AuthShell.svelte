<script lang="ts">
  import type { Snippet } from 'svelte';
  import { localeNames, locales, t, type Locale } from '$lib/i18n';
  import Brand from './Brand.svelte';

  let { locale, title, description, children, languageReturnTo }: {
    locale: Locale;
    title: string;
    description: string;
    children: Snippet;
    languageReturnTo?: '/join' | '/recover';
  } = $props();
</script>

<div class="auth-shell">
  <section class="auth-intro" aria-label={t(locale, 'brand.name')}>
    <Brand {locale} reverse />
    <div class="auth-intro-body">
      <p>{t(locale, 'public.instance')}</p>
      <p>{t(locale, 'public.summary')}</p>
    </div>
  </section>
  <section class="auth-form-panel">
    <form action="/language" method="POST" class="language-picker">
      {#if languageReturnTo}
        <input type="hidden" name="returnTo" value={languageReturnTo} />
      {/if}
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
