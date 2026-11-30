<script lang="ts">
  import { afterNavigate } from '$app/navigation';
  import { page } from '$app/state';
  import { t } from '$lib/i18n';
  import type { MessageKey } from '$lib/i18n';
  import Brand from '$lib/ui/Brand.svelte';
  import type { LayoutProps } from './$types';
  import '$lib/ui/theme.css';

  let { data, children }: LayoutProps = $props();

  const links = [
    { href: '/', label: 'nav.dashboard', icon: 'overview' },
    { href: '/dashboards', label: 'nav.providerDashboards', icon: 'dashboards' },
    { href: '/costs', label: 'nav.costs', icon: 'costs' },
    { href: '/usage', label: 'nav.usage', icon: 'usage' },
    { href: '/projects', label: 'nav.projects', icon: 'projects' },
    { href: '/connections', label: 'nav.connections', icon: 'connections' },
    { href: '/providers', label: 'nav.providers', icon: 'providers' },
    { href: '/alerts', label: 'nav.alerts', icon: 'alerts' },
    { href: '/settings', label: 'nav.settings', icon: 'settings' }
  ] as const satisfies readonly { href: string; label: MessageKey; icon: string }[];

  const themeOptions = [
    { value: 'system', label: 'theme.system' },
    { value: 'light', label: 'theme.light' },
    { value: 'dark', label: 'theme.dark' }
  ] as const;

  const publicPaths = ['/setup', '/login'];
  let admin = $derived(data.authenticated && !publicPaths.includes(page.url.pathname));
  let collapsed = $state(false);
  let sidebarLabel = $derived(t(data.locale, collapsed ? 'nav.expand' : 'nav.collapse'));
  let drawer = $state<HTMLDialogElement>();
  let drawerOpen = $state(false);

  function openDrawer() {
    drawer?.showModal();
    drawerOpen = Boolean(drawer?.open);
  }

  function closeDrawer() {
    drawer?.close();
  }

  function handleResize() {
    if (drawer?.open && !matchMedia('(max-width: 830px)').matches) closeDrawer();
  }

  afterNavigate(closeDrawer);
</script>

<svelte:window onresize={handleResize} />

<svelte:head>
  <meta name="color-scheme" content={data.theme === 'system' ? 'light dark' : data.theme} />
  {#if data.theme === 'system'}
    <meta name="theme-color" content="#F5F7FA" media="(prefers-color-scheme: light)" />
    <meta name="theme-color" content="#0B1421" media="(prefers-color-scheme: dark)" />
  {:else}
    <meta name="theme-color" content={data.theme === 'dark' ? '#0B1421' : '#F5F7FA'} />
  {/if}
</svelte:head>

{#snippet navigation()}
  <nav class="app-nav" aria-label={t(data.locale, 'nav.main')}>
    {#each links as link (link.href)}
      {@const current = page.url.pathname === link.href
        || (link.href !== '/' && page.url.pathname.startsWith(link.href + '/'))}
      {@const label = t(data.locale, link.label)}
      <a href={link.href} aria-current={current ? 'page' : undefined}
        aria-label={label} title={collapsed ? label : undefined}>
        <span class={'nav-icon nav-icon-' + link.icon} aria-hidden="true"></span>
        <span class="app-nav-label">{label}</span>
      </a>
    {/each}
  </nav>
{/snippet}

{#snippet signOut()}
  <form method="POST" action="/logout" class="sign-out">
    <button type="submit" class="sign-out-button" aria-label={t(data.locale, 'nav.logout')}
      title={collapsed ? t(data.locale, 'nav.logout') : undefined}>
      <span class="nav-icon nav-icon-logout" aria-hidden="true"></span>
      <span class="app-nav-label">{t(data.locale, 'nav.logout')}</span>
    </button>
  </form>
{/snippet}

{#snippet themePicker(id: string)}
  <form action="/theme" method="POST" class="theme-picker">
    <label for={id}>{t(data.locale, 'theme.label')}</label>
    <select {id} name="theme" value={data.theme}>
      {#each themeOptions as option (option.value)}
        <option value={option.value}>{t(data.locale, option.label)}</option>
      {/each}
    </select>
    <input type="hidden" name="returnTo" value={page.url.pathname + page.url.search} />
    <button class="button button-secondary button-compact" type="submit">{t(data.locale, 'theme.apply')}</button>
  </form>
{/snippet}

<a href="#main-content" class="skip-link">{t(data.locale, 'nav.skip')}</a>

{#if admin}
  <div class={['app-shell', collapsed && 'app-shell-collapsed']}>
    <div id="app-sidebar" class="app-sidebar">
      <a class="brand-link" href="/" aria-label={t(data.locale, 'brand.name')}>
        <Brand locale={data.locale} theme={data.theme} />
      </a>
      {@render navigation()}
      {@render signOut()}
    </div>
    <header class="app-topbar">
      <div class="topbar-desktop">
        <button type="button" class="icon-button" aria-label={sidebarLabel} title={sidebarLabel}
          aria-controls="app-sidebar" aria-expanded={!collapsed} onclick={() => collapsed = !collapsed}>
          <span class="nav-icon nav-icon-sidebar" aria-hidden="true"></span>
        </button>
        {@render themePicker('header-theme')}
      </div>
      <div class="topbar-mobile">
        <button type="button" class="icon-button" aria-label={t(data.locale, 'nav.open')}
          aria-controls="app-drawer" aria-expanded={drawerOpen} aria-haspopup="dialog" onclick={openDrawer}>
          <span class="nav-icon nav-icon-menu" aria-hidden="true"></span>
        </button>
        <a class="brand-link" href="/"><Brand locale={data.locale} theme={data.theme} /></a>
      </div>
    </header>
    <dialog id="app-drawer" class="app-drawer" aria-label={t(data.locale, 'nav.main')}
      bind:this={drawer} onclose={() => drawerOpen = false}>
      <header class="drawer-header">
        <button type="button" class="icon-button" aria-label={t(data.locale, 'nav.close')} onclick={closeDrawer}>
          <span class="nav-icon nav-icon-close" aria-hidden="true"></span>
        </button>
        <a class="brand-link" href="/"><Brand locale={data.locale} theme={data.theme} /></a>
      </header>
      {@render navigation()}
      {@render themePicker('drawer-theme')}
      {@render signOut()}
    </dialog>
    <main id="main-content" class="app-main" tabindex="-1">
      <div class="app-content">
        <p class="display-time-zone">{t(data.locale,'common.timeZone')} · {data.settings.timeZone}</p>
        {@render children()}
      </div>
    </main>
  </div>
{:else}
  <main id="main-content" class="public-main" tabindex="-1">
    {@render children()}
  </main>
{/if}
