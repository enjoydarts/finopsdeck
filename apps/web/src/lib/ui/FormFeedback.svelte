<script lang="ts">
  import { isPlainMessageKey, t, type Locale } from '$lib/i18n';

  let { locale, feedback }: {
    locale: Locale;
    feedback?: { error?: string; success?: string } | null;
  } = $props();
</script>

{#if feedback?.error}
  <p class="feedback feedback-error" role="alert">{t(locale, isPlainMessageKey(feedback.error) ? feedback.error : 'error.general')}</p>
{:else if isPlainMessageKey(feedback?.success)}
  <p class="feedback feedback-success" role="status">{t(locale, feedback.success)}</p>
{/if}
