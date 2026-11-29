<script lang="ts">
  import { t } from '$lib/i18n';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  let locale = $derived(data.locale);

  const names = { slack: 'Slack', discord: 'Discord' } as const;
  const deliveryStates = {
    pending: 'notifications.pending', sent: 'notifications.sent', failed: 'notifications.failed', unconfirmed: 'common.unknown'
  } as const;
</script>

<svelte:head>
  <title>{t(locale, 'notifications.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <a class="back-link" href="/alerts">{t(locale, 'alerts.title')}</a>
    <h1>{t(locale, 'notifications.title')}</h1>
    <p class="page-description">{t(locale, 'notifications.description')}</p>
  </div>
</header>

<FormFeedback {locale} feedback={form} />

{#each data.channels as channel (channel.kind)}
  <section class="panel form-panel" aria-labelledby={'heading-' + channel.kind}>
    <h2 id={'heading-' + channel.kind}>{names[channel.kind]}</h2>
    {#if channel.blocked}
      <p class="feedback feedback-error">{t(locale, 'notifications.blocked')}</p>
    {/if}
    {#if channel.latest}
      <dl class="data-facts">
        <div>
          <dt>{t(locale, 'notifications.latest')}</dt>
          <dd>{t(locale, deliveryStates[channel.latest])}</dd>
        </div>
      </dl>
    {/if}
    <form method="POST" action="?/save" class="stack-form">
      <input type="hidden" name="kind" value={channel.kind} />
      <input type="hidden" name="revision" value={channel.revision} />
      <label class="field">
        <span>{t(locale, channel.revision ? 'notifications.replaceUrl' : 'notifications.newUrl')}</span>
        <input type="password" name="endpoint" autocomplete="new-password" maxlength="512"
          spellcheck="false" required={!channel.revision} />
      </label>
      <label class="flex items-center gap-2">
        <input type="checkbox" name="enabled" checked={Boolean(channel.enabled)} />
        <span>{t(locale, 'notifications.enable')}</span>
      </label>
      <div><button type="submit" class="button button-primary">{t(locale, 'common.save')}</button></div>
    </form>
    {#if channel.revision}
      <div class="mt-4 flex flex-wrap gap-2">
        {#if channel.enabled}
          <form method="POST" action="?/test">
            <input type="hidden" name="kind" value={channel.kind} />
            <input type="hidden" name="revision" value={channel.revision} />
            <button type="submit" class="button button-secondary">{t(locale, 'notifications.sendTest')}</button>
          </form>
        {/if}
        <form method="POST" action="?/remove">
          <input type="hidden" name="kind" value={channel.kind} />
          <input type="hidden" name="revision" value={channel.revision} />
          <button type="submit" class="button button-danger">{t(locale, 'notifications.remove')}</button>
        </form>
      </div>
    {/if}
  </section>
{/each}
