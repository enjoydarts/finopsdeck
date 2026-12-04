# Team access

One FinOpsDeck installation is one workspace. The initial setup administrator is the workspace owner. All members can read the shared billing scope and set their own language, time zone, display currency and theme.

| Role | Access |
| --- | --- |
| Owner | Manage the workspace, invite admins or viewers, cancel unused invitations, manage read-only API tokens and authorize MCP clients. |
| Admin | View reports, manage connections, collections, imports, budgets and notifications, and download original imported invoice files. |
| Viewer | View reports and dashboards and run read-only calculations. |

The initial owner can use their installation access key and enroll a passkey in **Settings → Passkeys**. Any active owner can approve an MCP client on an instance with OAuth enabled. Provider credentials stay in encrypted storage. [Operations](operations.md) · [REST and MCP](api.md) · [MCP authorization](mcp-oauth.md)

Any active owner can use browser authorization for providers that offer it in the connection wizard. Complete authorization in the same signed-in browser session on the configured instance origin. Starting in a different browser, signing out, or losing the owner role requires a fresh authorization. Admins can use the provider's manual credentials setup where available.

## Invite a teammate

1. In **Settings → Team access**, enter the recipient’s name and select **Admin** or **Viewer**.
2. Copy the code from the confirmation and send it to the recipient through a trusted channel. Send the instance’s `/join` address separately from the code.
3. The recipient opens that page, enters the code, and follows their browser’s passkey prompt. Their next visit uses **Sign in with a passkey** on the normal sign-in page.

Each invitation expires after 24 hours and can be used once. Cancel an unused invitation on the team page. A workspace can have up to 20 live invitations and 50 seats, including reserved invitations. Use the configured instance origin for enrollment and sign-in.

## Manage members

In **Settings → Team access**, owners can change an enrolled member’s role, suspend access, or restore a suspended member. Each change requires approval with the acting owner’s own passkey. The initial owner can also approve with the installation access key. The approval applies to the displayed member and change, and a concurrent update can require the owner to review the latest state and try again.

Suspension invalidates the member’s browser sessions. After access is restored, the member signs in again. Role changes apply to subsequent requests. The initial owner keeps the installation recovery role, and the workspace always needs an active owner.

## Manage your passkeys

Open **Settings → Passkeys** to see your own registered credentials. To add another device, name the new passkey and approve with one you already use. Select **Create passkey**, then follow the browser prompt. Invited members can save up to 20 passkeys and must keep one for the current origin. Removing a credential also requires approval by one of your passkeys. The initial owner continues to use the installation access key for these changes.

## Recover a member’s account

An active enrolled member who loses access to their passkeys can contact an owner to confirm their identity. The owner opens **Settings → Team access → Account recovery**, selects the member and confirms the action with their own passkey. The initial owner can also confirm with the installation access key. Share the recovery code through a trusted channel, separately from the instance’s `/recover` address. A code expires after 30 minutes and can be used once. An owner can replace or cancel it.

The member opens the recovery page while signed out, enters the code and creates a new passkey. Recovery preserves their account, role and display settings. It retires their previous passkeys and browser sessions. For a recovered owner, clients with MCP OAuth grants issued by that owner need fresh authorization. The initial owner’s recovery path uses their installation access key.

## Review audit history

The **Audit history** link on the team page shows the past 90 days of invitation, member, passkey and recovery changes. Events include the actor, target, time and, for role and status changes, the values before and after the change. Available target names are retained for historical events. Audit fields exclude credentials, invitation and recovery codes, and session tokens.

Transfer of the initial installation ownership is follow-up work. [Team access architecture](decisions/0005-team-access.md)
