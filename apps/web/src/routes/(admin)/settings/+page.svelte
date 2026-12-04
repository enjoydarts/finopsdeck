<script lang="ts">
  import { enhance, type SubmitFunction } from '$app/forms';
  import { formatDateTime, t } from '$lib/i18n';
  import FormFeedback from '$lib/ui/FormFeedback.svelte';
  import PreferencesFields from '$lib/ui/PreferencesFields.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  let locale = $derived(data.locale);
  let timeZone = $derived(data.settings.timeZone);
  let creatingToken = $state(false);

  const submitToken: SubmitFunction = ({ cancel }) => {
    if (creatingToken) {
      cancel();
      return;
    }

    creatingToken = true;
    return async ({ update }) => {
      try {
        await update();
      } finally {
        creatingToken = false;
      }
    };
  };
</script>

<svelte:head>
  <title>{t(locale, 'settings.title')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <h1>{t(locale, 'settings.title')}</h1>
    <p class="page-description">{t(locale, 'settings.description')}</p>
  </div>
</header>

<FormFeedback {locale} feedback={form} />

<div class="settings-grid">
<section class="panel form-panel" aria-labelledby="display-heading">
  <h2 id="display-heading">{t(locale, 'settings.display')}</h2>
  <form method="POST" action="?/save" class="stack-form">
    <PreferencesFields {locale} timeZone={data.selectedZone} searchable displayCurrency={data.settings.displayCurrency}
      timeZones={data.timeZones} currencyCodes={data.currencies} />
    <div><button class="button button-primary" type="submit">{t(locale, 'common.save')}</button></div>
  </form>
  {#if data.canManageWorkspace}
    <div class="mt-4"><a href="/settings/fx">{t(locale, 'fx.title')}</a></div>
  {/if}
</section>

<div class="settings-tools">
<section class="panel form-panel" aria-labelledby="theme-heading">
  <h2 id="theme-heading">{t(locale, 'theme.label')}</h2>
  <form method="POST" action="/theme" class="theme-settings">
    <input type="hidden" name="returnTo" value="/settings" />
    <label class="field">
      <span class="visually-hidden">{t(locale, 'theme.label')}</span>
      <select name="theme" value={data.theme}>
        <option value="system">{t(locale, 'theme.system')}</option>
        <option value="light">{t(locale, 'theme.light')}</option>
        <option value="dark">{t(locale, 'theme.dark')}</option>
      </select>
    </label>
    <button class="button button-secondary" type="submit">{t(locale, 'theme.apply')}</button>
  </form>
</section>

{#if data.usesBootstrapAccount}
<section class="panel form-panel" aria-labelledby="passkeys-heading">
  <h2 id="passkeys-heading">{t(locale, 'passkeys.title')}</h2>
  <p>{t(locale, 'passkeys.description')}</p>
  <a class="button button-secondary" href="/settings/passkeys">{t(locale, 'passkeys.title')}</a>
</section>
{/if}

{#if data.canManageTeam}
<section class="panel form-panel" aria-labelledby="team-heading">
  <h2 id="team-heading">{t(locale, 'team.title')}</h2>
  <p>{t(locale, 'team.description')}</p>
  <a class="button button-secondary" href="/settings/team">{t(locale, 'team.manage')}</a>
</section>
{/if}

{#if data.canManageWorkspace}
<section class="panel form-panel" aria-labelledby="diagnostics-heading">
  <h2 id="diagnostics-heading">{t(locale, 'diagnostics.title')}</h2>
  <p>{t(locale, 'settings.diagnosticsHelp')}</p>
  <a class="button button-secondary" href="/settings/diagnostics">{t(locale, 'diagnostics.title')}</a>
</section>
{/if}

</div>
{#if data.canManageTokens}
<section class="panel form-panel token-panel" aria-labelledby="tokens-heading">
  <h2 id="tokens-heading">{t(locale, 'settings.tokens')}</h2>
  <p class="page-description">{t(locale, 'settings.tokensDescription')}</p>
  {#if data.usesBootstrapAccount}
    <a class="button button-secondary" href="/settings/mcp">{t(locale, 'mcpOAuth.title')}</a>
  {/if}
  {#if form?.token}
    <div class="new-token">
      <label class="field">
        <span>{t(locale, 'settings.tokenValue')}</span>
        <input type="text" value={form.token} readonly spellcheck="false" autocomplete="off"
          aria-describedby="token-warning" />
      </label>
      <p id="token-warning">{t(locale, 'settings.tokenWarning')}</p>
    </div>
  {/if}
  <form method="POST" action="?/createToken" class="token-form mt-4 mb-3 flex flex-wrap items-end gap-2"
    {@attach (element) => enhance(element, submitToken).destroy}>
    <label class="field">
      <span>{t(locale, 'settings.tokenLabel')}</span>
      <input name="label" type="text" required maxlength="80" />
    </label>
    <label class="field">
      <span>{t(locale, 'settings.tokenDays')}</span>
      <input name="days" type="number" min="1" max="365" step="1" value="30" required />
    </label>
    <button class="button button-secondary" type="submit" disabled={creatingToken}>
      {t(locale, creatingToken ? 'common.saving' : 'settings.createToken')}
    </button>
  </form>
  {#if data.tokens.length}
    <ul class="record-list token-list">
      {#each data.tokens as token (token.id)}
        <li>
          <div>
            <span class="record-name">{token.label}</span>
            <p class="table-secondary">
              {t(locale, 'settings.tokenExpires')}
              <time datetime={new Date(token.expiresAt).toISOString()}>
                {formatDateTime(locale, timeZone, token.expiresAt)}
              </time>
            </p>
          </div>
          <form method="POST" action="?/revokeToken">
            <input type="hidden" name="tokenId" value={token.id} />
            <button class="button button-danger button-compact" type="submit">
              {t(locale, 'settings.revokeToken')}
            </button>
          </form>
        </li>
      {/each}
    </ul>
  {:else}
    <p class="token-empty">{t(locale, 'settings.noTokens')}</p>
  {/if}
</section>
{/if}
</div>

<style>
  .settings-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start; gap: 1rem; }
  .settings-tools { display: grid; min-width: 0; gap: 1rem; }
  .settings-tools p { margin-block-end: .8rem; color: var(--muted); }
  .theme-settings { display: flex; flex-wrap: wrap; align-items: center; gap: .65rem; }
  .theme-settings label { flex: 1 1 10rem; }
  .token-panel { grid-column: 1 / -1; }
  @media (max-width: 54rem) { .settings-grid { grid-template-columns: 1fr; } }
</style>
