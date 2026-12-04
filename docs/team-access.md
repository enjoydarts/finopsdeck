# Team access

One FinOpsDeck installation is one workspace. The initial setup administrator is the workspace owner. All members can read the shared billing scope and set their own language, time zone, display currency and theme.

| Role | Access |
| --- | --- |
| Owner | Manage the workspace, invite admins or viewers, cancel unused invitations, manage read-only API tokens and authorize MCP clients. |
| Admin | View reports, manage connections, collections, imports, budgets and notifications, and download original imported invoice files. |
| Viewer | View reports and dashboards and run read-only calculations. |

The initial owner can use their installation access key and enroll a passkey in **Settings → Passkeys**. Any active owner can approve an MCP client on an instance with OAuth enabled. Provider credentials stay in encrypted storage. [Operations](operations.md) · [REST and MCP](api.md) · [MCP authorization](mcp-oauth.md)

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

## Review audit history

The **Audit history** link on the team page shows the past 90 days of invitation, member and passkey changes. Events include the actor, target, time and, for role and status changes, the values before and after the change. Available target names are retained for historical events. Audit fields exclude credentials, invitation codes and session tokens.

Individual recovery and transfer of the initial installation ownership are follow-up work. [Team access architecture](decisions/0005-team-access.md)
