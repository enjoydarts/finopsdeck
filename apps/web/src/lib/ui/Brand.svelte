<script lang="ts">
  import { t, type Locale } from '$lib/i18n';

  let { locale, reverse = false }: { locale: Locale; reverse?: boolean } = $props();
</script>

<span class={['brand', reverse && 'brand-reverse']}>
  <span class="brand-mark" aria-hidden="true"></span>
  <span class="brand-wordmark">{t(locale, 'brand.name')}</span>
</span>
