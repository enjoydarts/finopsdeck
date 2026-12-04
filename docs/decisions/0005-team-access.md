# Team access and authorization

Proposed 2026-12-04. This decision covers the design and rollout of team access. The implementation includes the bootstrap owner migration, browser route permissions, personal settings, and initial onboarding with individual passkeys.

## Original single-administrator model

The singleton administrator owns the instance origin and display preferences. Browser sessions and saved passkeys point to that administrator. The request hook distinguishes a browser session from read-only REST and MCP credentials. OAuth grants use the subject `admin` and scope `mcp:read`. Credential records use encrypted storage separate from connection metadata. [Request hook](../../apps/web/src/hooks.server.ts) · [Initial schema](../../packages/db/migrations/0001_initial.sql) · [Passkey schema](../../packages/db/migrations/0004_passkeys.sql) · [OAuth consent handler](../../apps/web/src/routes/authorize/+server.ts)

## Decision

Treat one FinOpsDeck installation as one workspace. Add individual member identities and role assignments to the current database. All members share the workspace's billing scope. Locale, time zone, display currency and theme are personal settings. Connection configuration, schedules, allocations, and the canonical origin are workspace settings.

| Action | Owner | Admin | Viewer |
| --- | --- | --- | --- |
| Read dashboards, reports and saved evidence | Yes | Yes | Yes |
| Manage own display settings and passkeys | Yes | Yes | Yes |
| Configure connections, collections, imports, budgets and notifications | Yes | Yes | No |
| Download original imported invoice files | Yes | Yes | No |
| Issue and revoke workspace read credentials | Yes | No | No |
| Invite, suspend or change the role of a member | Yes | No | No |
| Read the administrative audit history | Yes | No | No |

Connection administration permits validation and replacement of supplied secrets. Responses, exports, notifications and audit events expose the provider and connection identifiers with sanitized status. The existing collector retains decryption authority for outbound provider requests.

Resolve the member's current role from an indexed session lookup on each authenticated request. Define an explicit permission for every protected endpoint and action, including named form actions and provider authorization callbacks. Report views that use POST for read-only calculations declare that permission explicitly and keep the origin check. A request without a matching permission is denied server-side. Enforce membership status and role on sensitive database mutations as part of the same guarded batch as the change. Use a stable action identifier and a limited set of metadata fields for authorization and audit.

Team onboarding uses owner-created, expiring, single-use invitations. Store a hash of the invitation token, the proposed member and role, and its expiration time. The owner shares the invite through an existing trusted channel and can revoke it before redemption. The recipient proves possession of the token and enrolls a passkey in a same-origin ceremony tied to the pending member. Activating a member consumes the invitation atomically. Keep the token out of request URLs, audit fields, and session identifiers. Reuse the current login rate limits and add a bounded invitation redemption window. Require a recent individual sign-in for role changes and owner transfer. An atomic check protects the final active owner.

## Migration and machine access

1. Add a workspace member table, personal preferences and a stable bootstrap owner. Migrate the existing administrator's preferences, sessions, and passkey ownership to that member. Preserve passkey IDs, user handles and origin. Existing access-key sign-in continues to identify only the bootstrap owner during this migration.
2. Add and exercise explicit endpoint permissions before invitations allow a second member. Split instance settings and member settings. Verify owner login, passkey registration and recovery on the current single-member deployment.
3. Retain existing REST read tokens as revocable workspace read credentials. Keep the existing read-only API surface. New OAuth grants identify the issuing owner, retain `mcp:read`, and validate the issuer's current authority and the resource on access. The reserved `admin` OAuth subject resolves to the bootstrap member and remains usable while that member is an active owner. Owners can revoke or rotate credentials. A membership or role change affects the issuer's grants on the next authenticated request.
4. Enable invitations, member preferences and roles after endpoint and migration verification. Add a workspace audit log for invites, role changes, session revocation, credential operations and other sensitive configuration changes. Commit audit events alongside D1 state changes. External operations record an intent and a subsequent result with the same event reference. Store actor, action, target identifier, outcome and UTC time. Use bounded reads and retention in the existing housekeeping path.

Keep the existing single-owner route available through the migration until the migrated owner has a verified sign-in and recovery path. Once any second member can authenticate, an older single-owner Worker would interpret member sessions incorrectly. Recovery at that point uses the compatible authorization code and a tested database backup. Ordinary provider collection continues under its existing workspace service identity.

Migration `0095` links the existing administrator to the workspace owner and copies display preferences. The existing session and passkey rows keep their schema and identifiers. Browser requests resolve an active owner through the existing session token hash, and the legacy access key and passkey routes issue sessions for that owner. The previous Worker can still perform setup and write owner preferences during deployment. The migration's triggers synchronize these writes. The REST read tokens retain their existing workspace scope. A legacy MCP OAuth grant still uses the reserved `admin` subject and requires an active bootstrap owner. Owner requests continue to use one indexed session lookup followed by one member lookup. The deployment adds no environment variables, Worker triggers, or Queue operations. [Migration](../../packages/db/migrations/0095_workspace_owner.sql) · [Upgrade tests](../../apps/web/test/workspace-owner.test.ts)

Migration `0096` provides separate session storage for additional members. The server resolves the current member and role for each browser request. The route registry declares minimum roles for protected pages, server endpoints and named form actions. Unregistered operations are denied. An inventory test compares the registry with the installed route source files. Read-only simulations allow viewers and original invoice downloads require an admin. Legacy passkeys, provider browser OAuth and initial MCP consent remain bound to the bootstrap identity until their respective migrations. Additional sessions expire through the existing housekeeping job, which removes up to 20 per invocation using an expiration index. Member enrollment and audited role changes remain open. [Session storage](../../packages/db/migrations/0096_workspace_member_sessions.sql) · [Route permissions](../../apps/web/src/lib/server/workspace-permissions.ts) · [Coverage tests](../../apps/web/test/workspace-permissions.test.ts)

Settings exposes personal locale, time zone and display currency to all roles. A save targets the member identified by the current session and checks active status in the update. The bootstrap owner still writes to the administrator row with the existing synchronization trigger. Migration `0097` adds a personal theme, loaded alongside the other preferences by the existing session query. Anonymous pages and the initial owner before their first account theme change retain the browser theme. Additional members start with the system theme. Settings only queries shared access token metadata for owners. Admins and owners can open workspace diagnostics and exchange rate configuration. [Settings](../../apps/web/src/routes/(admin)/settings/+page.server.ts) · [Theme migration](../../packages/db/migrations/0097_workspace_member_theme.sql)

Migration `0098` adds short-lived invitations, browser-bound enrollment challenges, additional member passkeys and administrative audit events. Owners can reserve an admin or viewer seat for 24 hours and cancel unredeemed invitations. The invitation code appears once in the creation response and is stored as a hash. The enrollment transaction claims the invite, saves the verified credential, activates the member, creates the session and records the event. The member's sign-in uses the same passkey form as the bootstrap owner and a separate credential store. Indexed cleanup removes up to 20 rows from each invitation, challenge and audit expiration set per existing housekeeping batch. Role administration, member recovery, audit views and issuing-subject migration for MCP remain open. [Member guide](../team-access.md) · [Migration](../../packages/db/migrations/0098_workspace_invitations.sql) · [Worker tests](../../apps/web/integration/team-invitations.test.mjs)

## Acceptance

- Upgrade a working single-owner database without altering saved provider data, active passkey identity or read API behavior. Verify a recovery path if the current owner loses browser access.
- Exercise the full viewer, admin and owner route/action matrix. Include missing and disabled members, stale sessions after a role change, concurrent owner transfers, direct requests, read-only POSTs, provider callbacks and same-origin validation.
- Verify invitation expiry, reuse, concurrency, revocation, replayed enrollment and correct actor attribution. Scan administrative output for hidden credentials, bearer tokens, invitation codes and provider secrets.
- Verify REST and MCP read compatibility, consent subject binding, token revocation and the OAuth audience. Exercise the owner and viewer experience with keyboard controls, responsive layouts and all required locales.
- Confirm that routine collection and query budgets remain bounded. Team access uses the existing D1 and Worker deployment with no additional environment variables or recurring services.
