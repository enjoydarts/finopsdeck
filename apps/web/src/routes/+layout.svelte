<script lang="ts">
  import { page } from '$app/state';
  import { t } from '$lib/i18n';
  import type { MessageKey } from '$lib/i18n';
  import type { LayoutProps } from './$types';
  import '$lib/ui/theme.css';

  let { data, children }: LayoutProps = $props();

  const links = [
    { href: '/', label: 'nav.dashboard', icon: 'overview' },
    { href: '/usage', label: 'nav.usage', icon: 'usage' },
    { href: '/costs', label: 'nav.costs', icon: 'costs' },
    { href: '/projects', label: 'nav.projects', icon: 'providers' },
    { href: '/connections', label: 'nav.connections', icon: 'connections' },
    { href: '/providers', label: 'nav.providers', icon: 'providers' },
    { href: '/alerts', label: 'nav.alerts', icon: 'alerts' },
    { href: '/settings', label: 'nav.settings', icon: 'settings' }
  ] as const satisfies readonly { href: string; label: MessageKey; icon: string }[];

  const publicPaths = ['/setup', '/login'];
  let admin = $derived(data.authenticated && !publicPaths.includes(page.url.pathname));
</script>

<svelte:head>
  <meta name="color-scheme" content="light dark" />
  <meta name="theme-color" content="#f4f7fa" media="(prefers-color-scheme: light)" />
  <meta name="theme-color" content="#121b28" media="(prefers-color-scheme: dark)" />
</svelte:head>

<a href="#main-content" class="skip-link">{t(data.locale, 'nav.skip')}</a>

{#if admin}
  <div class="app-shell">
    <header class="app-sidebar">
      <a class="brand" href="/">
        <span class="brand-mark" aria-hidden="true"><i></i><i></i><i></i></span>
        <span>{t(data.locale, 'brand.name')}</span>
      </a>
      <nav class="app-nav" aria-label={t(data.locale, 'nav.main')}>
        {#each links as link (link.href)}
          {@const current = link.href === '/'
            ? page.url.pathname === '/'
            : page.url.pathname === link.href || page.url.pathname.startsWith(link.href + '/')}
          <a href={link.href} aria-current={current ? 'page' : undefined}>
            <span class={'nav-icon nav-icon-' + link.icon} aria-hidden="true"></span>
            <span>{t(data.locale, link.label)}</span>
          </a>
        {/each}
      </nav>
      <form method="POST" action="/logout" class="sign-out">
        <button type="submit" class="sign-out-button">{t(data.locale, 'nav.logout')}</button>
      </form>
    </header>
    <main id="main-content" class="app-main" tabindex="-1">
      <div class="app-content">
        {@render children()}
      </div>
    </main>
  </div>
{:else}
  <main id="main-content" class="public-main" tabindex="-1">
    {@render children()}
  </main>
{/if}
