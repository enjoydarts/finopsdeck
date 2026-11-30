# Read-only MCP OAuth

A self-hosted FinOpsDeck instance can issue OAuth credentials for its own `/mcp` endpoint. The account owner opts in by binding a dedicated Workers KV namespace as `OAUTH_KV` and registering a client in Settings. The existing API/MCP read tokens continue to work independently.

## Connect a client

1. Complete FinOpsDeck setup on its canonical HTTPS origin. In the instance's Worker configuration, add the OAuth namespace alongside its existing bindings, then build and deploy the Worker using that configuration. Use the namespace ID belonging to this instance.

   ```json
   "kv_namespaces": [
     { "binding": "OAUTH_KV", "id": "<your namespace ID>" }
   ]
   ```

2. Choose a client that supports a pre-registered OAuth client ID, PKCE S256, and Streamable HTTP. Copy the client's exact HTTPS callback URI, or its loopback callback for a local application. Sign in to FinOpsDeck and open **Settings → MCP OAuth clients**. Enter a recognizable client name and that URI. Register it and copy the ID shown in the confirmation. The client list can take longer to reflect the new registration.
3. Configure the client with `https://<your-instance>/mcp`, the displayed client ID, token endpoint authentication method `none`, and the scope `mcp:read`. The client leaves its secret empty. Its authorization-code and refresh requests must include the exact MCP URL as `resource`.
4. Start the connection in the client. Sign in to FinOpsDeck, check the client name, callback host and data types on the consent page, then approve. The client can now list and call the read-only tools. To remove an integration, revoke the client in the same settings screen. A client can also revoke its grant at the discovered revocation endpoint.

## Protocol and storage

The MCP endpoint's `401` response advertises `/.well-known/oauth-protected-resource/mcp`. The resource metadata publishes the canonical issuer. Authorization-server metadata is available at `/.well-known/oauth-authorization-server`. FinOpsDeck handles login and explicit consent at `/authorize`. Cloudflare's provider exchanges codes, rotates refresh tokens, and accepts revocations at `/oauth/token`. Access tokens expire in one hour, and the grant expires 30 days after exchange. OAuth tokens are scoped to the instance's MCP endpoint. Registration is an administrator action. Public DCR and remote client metadata documents are disabled. [Cloudflare OAuth authorization server](https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/authorization-server.md)

The Worker uses `@cloudflare/workers-oauth-provider` 1.4.0. It validates access tokens directly in the same Worker, using the setup-time origin stored in D1. KV holds the library's registrations, consent transactions, grants and token hashes. This deployment requires one optional KV namespace. It uses no additional Worker service or OAuth secret. Under the Workers Free plan KV includes 100,000 keys read, 1,000 keys written, 1,000 keys deleted and 1,000 list operations per day with 1 GB of storage. Paid usage can incur charges. Revocation and registration may take more than 60 seconds to propagate across Cloudflare locations. [KV pricing](https://developers.cloudflare.com/kv/platform/pricing/) · [KV consistency](https://developers.cloudflare.com/kv/concepts/how-kv-works/)

## Local verification

Run `pnpm build` followed by `node --test apps/web/integration/mcp-oauth.test.mjs`. The test starts the built Worker with temporary local D1 and KV, registers a client, opens the Japanese consent page, checks rejection and approval, exchanges a code, calls MCP, refreshes, and revokes. Hosted ChatGPT, Claude and Codex client interoperability requires separate live verification for each client.
