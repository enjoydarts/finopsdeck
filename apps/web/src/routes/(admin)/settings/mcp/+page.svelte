<script lang="ts">
  import { t } from '$lib/i18n';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  let locale = $derived(data.locale);
</script>

<svelte:head><title>{t(locale, 'mcpOAuth.title')} · {t(locale, 'brand.name')}</title></svelte:head>
<header class="page-header">
  <h1>{t(locale, 'mcpOAuth.title')}</h1>
  <a class="button button-secondary" href="/settings">{t(locale, 'common.back')}</a>
</header>
<FormFeedback {locale} feedback={form} />
{#if data.enabled}
  {#if form?.clientId}
    <p class="panel-note">{t(locale, 'mcpOAuth.clientId')} <code data-created-client>{form.clientId}</code></p>
  {/if}
  <form class="panel form-panel stack-form" method="POST" action="?/register">
    <label class="field"><span>{t(locale, 'mcpOAuth.name')}</span><input name="name" maxlength="80" required /></label>
    <label class="field"><span>{t(locale, 'mcpOAuth.redirect')}</span><input type="url" name="redirectUri" maxlength="1024" required /></label>
    <div><button class="button button-primary">{t(locale, 'mcpOAuth.register')}</button></div>
  </form>
  {#if data.clients.length}
    <ul class="panel record-list">
      {#each data.clients as client (client.clientId)}
        <li>
          <div><strong>{client.clientName}</strong><p>{client.redirectUri}</p><p>{t(locale, 'mcpOAuth.clientId')} <code>{client.clientId}</code></p></div>
          <form method="POST" action="?/revoke">
            <input type="hidden" name="clientId" value={client.clientId} />
            <button class="button button-danger">{t(locale, 'settings.revokeToken')}</button>
          </form>
        </li>
      {/each}
    </ul>
  {/if}
{:else}
  <p class="panel">{t(locale, 'mcpOAuth.disabled')}</p>
{/if}
