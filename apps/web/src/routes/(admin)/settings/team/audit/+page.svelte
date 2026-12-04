<script lang="ts">
  import { formatDateTime, t } from '$lib/i18n';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  let locale = $derived(data.locale);
  const actionLabels = {
    'invitation.created': 'team.invited',
    'invitation.revoked': 'team.revoked',
    'invitation.redeemed': 'team.auditInvitationRedeemed',
    'member.role_changed': 'team.auditRoleChanged',
    'member.suspended': 'team.auditMemberSuspended',
    'member.resumed': 'team.auditMemberResumed',
    'passkey.added': 'team.auditPasskeyAdded',
    'passkey.removed': 'team.auditPasskeyRemoved',
    'recovery.issued': 'recovery.auditIssued',
    'recovery.revoked': 'recovery.auditRevoked',
    'recovery.completed': 'recovery.auditCompleted',
    'ownership.proposed': 'ownership.auditProposed',
    'ownership.canceled': 'ownership.auditCanceled',
    'ownership.transferred': 'ownership.auditTransferred'
  } as const;
  const roleLabels = { owner: 'team.owner', admin: 'team.admin', viewer: 'team.viewer' } as const;
  const statusLabels = { active: 'team.active', suspended: 'team.suspended' } as const;
</script>

<svelte:head>
  <title>{t(locale, 'team.auditTitle')} · {t(locale, 'brand.name')}</title>
</svelte:head>

<header class="page-header">
  <div>
    <a href="/settings/team">{t(locale, 'team.title')}</a>
    <h1>{t(locale, 'team.auditTitle')}</h1>
    <p class="page-description">{t(locale, 'team.auditDescription')}</p>
  </div>
</header>

{#snippet identity(name: string | null, id: string | null)}
  {#if name}
    <bdi>{name}</bdi>
  {/if}
  {#if id}
    <span class:table-secondary={name !== null} class="audit-id"><bdi>{id}</bdi></span>
  {/if}
  {#if !name && !id}
    {t(locale, 'team.auditUnknown')}
  {/if}
{/snippet}

<div class="audit-content">
  {#if data.events.length}
    <ol class="panel record-list" aria-label={t(locale, 'team.auditTitle')}>
      {#each data.events as event (event.id)}
        <li class="audit-event" data-team-audit-event={event.id}>
          <div class="audit-event-heading">
            <h2>{t(locale, actionLabels[event.action])}</h2>
            <time class="table-secondary" datetime={new Date(event.createdAt).toISOString()}>
              {formatDateTime(locale, data.settings.timeZone, event.createdAt)}
            </time>
          </div>
          <dl class="audit-detail">
            <div>
              <dt>{t(locale, 'team.auditActor')}</dt>
              <dd>{@render identity(event.actorName, event.actorId)}</dd>
            </div>
            <div>
              <dt>{t(locale, 'team.auditTarget')}</dt>
              <dd>{@render identity(event.targetName, event.targetId)}</dd>
            </div>
            <div>
              <dt>{t(locale, 'team.auditOutcome')}</dt>
              <dd>{t(locale, 'team.auditSuccess')}</dd>
            </div>
            {#if event.beforeRole && event.afterRole}
              <div>
                <dt>{t(locale, 'team.role')}</dt>
                <dd>{t(locale, 'team.auditTransition', {
                  before: t(locale, roleLabels[event.beforeRole]),
                  after: t(locale, roleLabels[event.afterRole])
                })}</dd>
              </div>
            {/if}
            {#if event.beforeStatus && event.afterStatus}
              <div>
                <dt>{t(locale, 'team.auditStatus')}</dt>
                <dd>{t(locale, 'team.auditTransition', {
                  before: t(locale, statusLabels[event.beforeStatus]),
                  after: t(locale, statusLabels[event.afterStatus])
                })}</dd>
              </div>
            {/if}
          </dl>
        </li>
      {/each}
    </ol>
  {:else}
    <p class="panel form-panel">{t(locale, 'team.auditEmpty')}</p>
  {/if}

  {#if data.hasCursor || data.nextCursor}
    <nav class="audit-pagination" aria-label={t(locale, 'team.auditPagination')}>
      {#if data.hasCursor}
        <a class="button button-secondary" href="/settings/team/audit">{t(locale, 'team.auditNewest')}</a>
      {/if}
      {#if data.nextCursor}
        <a class="button button-secondary" href={'?cursor=' + encodeURIComponent(data.nextCursor)} rel="next"
          data-team-audit-next>{t(locale, 'team.auditOlder')}</a>
      {/if}
    </nav>
  {/if}
</div>

<style>
  .audit-content { display: grid; gap: 1rem; max-inline-size: 49rem; }
  .audit-content .audit-event { display: grid; gap: 0.65rem; padding-block: 1rem; }
  .audit-event-heading, .audit-pagination { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.45rem 1rem; }
  .audit-event-heading { justify-content: space-between; }
  .audit-event h2 { font-size: 1rem; }
  .audit-detail { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 11rem), 1fr)); gap: 0.65rem 1rem; }
  .audit-detail dt { color: var(--muted); font-size: 0.8rem; }
  .audit-detail dd { margin: 0; overflow-wrap: anywhere; }
  .audit-id { display: block; }
</style>
