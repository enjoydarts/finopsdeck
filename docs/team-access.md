# Team access

One FinOpsDeck installation is one workspace. The initial setup administrator is the workspace owner. All members can read the shared billing scope and set their own language, time zone, display currency and theme.

| Role | Access |
| --- | --- |
| Owner | Manage the workspace, invite admins or viewers, cancel unused invitations and issue or revoke read-only API tokens. |
| Admin | View reports, manage connections, collections, imports, budgets and notifications, and download original imported invoice files. |
| Viewer | View reports and dashboards and run read-only calculations. |

The initial owner can use their installation access key, enroll a passkey in **Settings → Passkeys**, and authorize MCP clients through the existing consent flow. Provider credentials stay in encrypted storage. [Operations](operations.md) · [REST and MCP](api.md) · [MCP authorization](mcp-oauth.md)

## Invite a teammate

1. In **Settings → Team access**, enter the recipient’s name and select **Admin** or **Viewer**.
2. Copy the code from the confirmation and send it to the recipient through a trusted channel. Send the instance’s `/join` address separately from the code.
3. The recipient opens that page, enters the code, and follows their browser’s passkey prompt. Their next visit uses **Sign in with a passkey** on the normal sign-in page.

Each invitation expires after 24 hours and can be used once. Cancel an unused invitation on the team page. A workspace can have up to 20 live invitations and 50 seats, including reserved invitations. Use the configured instance origin for enrollment and sign-in.

Invitation creation, cancellation and redemption record an actor, event, target, outcome and time for 90 days. The D1 audit events exclude invitation codes, passkeys and session tokens. The current team page lists members and pending invitations. Role changes, member recovery, added passkeys and audit history in the UI are follow-up work. [Team access architecture](decisions/0005-team-access.md)
