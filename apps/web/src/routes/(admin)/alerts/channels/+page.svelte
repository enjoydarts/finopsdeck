<script lang="ts">
  import { formatDateTime, t } from '$lib/i18n';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  let locale = $derived(data.locale);

  const names = { slack: 'Slack', discord: 'Discord' } as const;
  const deliveryStates = {
    pending: 'notifications.pending', sent: 'notifications.sent', failed: 'notifications.failed', unconfirmed: 'common.unknown'
  } as const;
  const cadences = {
    daily: 'scheduledReports.daily', weekly: 'scheduledReports.weekly', monthly: 'scheduledReports.monthly'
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

{#if !form?.reportFeedback}
  <FormFeedback {locale} feedback={form} />
{/if}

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

<section id="scheduled-reports" class="panel form-panel" aria-labelledby="heading-scheduled-reports">
  <h2 id="heading-scheduled-reports">{t(locale, 'scheduledReports.title')}</h2>
  <div class="mb-4">
    <p class="page-description">{t(locale, 'scheduledReports.description')}</p>
    <p class="page-description">{t(locale, 'scheduledReports.deliveryHelp')}</p>
    <p id="report-mute-help" class="page-description text-sm">{t(locale, 'scheduledReports.muteHelp')}</p>
    <p id="report-severity-help" class="page-description text-sm">{t(locale, 'alerts.severityHelp')}</p>
  </div>
  {#if form?.reportFeedback}
    <FormFeedback {locale} feedback={form} />
  {/if}
  {#each data.scheduledReports as report (report.cadence)}
    <form method="POST" action="?/saveScheduledReport#scheduled-reports"
      class="stack-form border-t border-[var(--border)] py-4" aria-labelledby={'heading-' + report.cadence}>
      <h3 id={'heading-' + report.cadence}>{t(locale, cadences[report.cadence])}</h3>
      <input type="hidden" name="cadence" value={report.cadence} />
      <input type="hidden" name="revision" value={report.revision} />
      <label class="field">
        <span>{t(locale, 'common.status')}</span>
        <select name="mode" value={report.mode} aria-describedby="report-mute-help" required>
          <option value="off">{t(locale, 'scheduledReports.off')}</option>
          <option value="active">{t(locale, 'scheduledReports.active')}</option>
          <option value="muted">{t(locale, 'scheduledReports.muted')}</option>
        </select>
      </label>
      <label class="field">
        <span>{t(locale, 'alerts.severity')}</span>
        <select name="severity" value={report.severity} aria-describedby="report-severity-help" required>
          <option value="all">{t(locale, 'scheduledReports.allSeverities')}</option>
          <option value="critical">{t(locale, 'scheduledReports.criticalOnly')}</option>
        </select>
      </label>
      <label class="field">
        <span>{t(locale, 'common.timeZone')}</span>
        <select name="timeZone" value={report.timeZone} required>
          {#each data.reportTimeZones as timeZone (timeZone)}
            <option value={timeZone}>{timeZone}</option>
          {/each}
        </select>
      </label>
      {#if report.nextRunAt !== null}
        <dl class="data-facts">
          <div>
            <dt>{t(locale, 'scheduledReports.nextRun')}</dt>
            <dd><time datetime={new Date(report.nextRunAt).toISOString()}>{formatDateTime(locale, report.timeZone, report.nextRunAt)}</time></dd>
          </div>
        </dl>
      {/if}
      <div><button type="submit" class="button button-primary">{t(locale, 'common.save')}</button></div>
    </form>
  {/each}
</section>
