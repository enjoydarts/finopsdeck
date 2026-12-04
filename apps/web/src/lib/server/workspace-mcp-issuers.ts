const now = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const consentLifetimeMs = 5 * 60_000;
const maxSessionConsents = 8;

export function hasOAuthStorage(env: Env): env is Env & { OAUTH_KV: KVNamespace } {
  return 'OAUTH_KV' in env && Boolean(env.OAUTH_KV);
}

// Both consent statements bind the actor and session to ?1 and ?2.
const liveOwner = `FROM workspace_members AS owner
  WHERE owner.id=?1 AND owner.role='owner' AND owner.status='active'
    AND (EXISTS (SELECT 1 FROM sessions
      WHERE token_hash=?2 AND admin_id=owner.bootstrap_admin_id AND expires_at>${now})
      OR EXISTS (SELECT 1 FROM workspace_member_sessions
      WHERE token_hash=?2 AND member_id=owner.id AND expires_at>${now}))`;
const currentConsent = `FROM workspace_mcp_consents
  WHERE actor_id=?1 AND session_hash=?2 AND handle_hash=?3 AND expires_at>${now}
    AND mcp_grant_epoch=(SELECT owner.mcp_grant_epoch ${liveOwner})`;

export function mcpIssuerEpoch(db: D1Database, issuerId: string): Promise<number | null> {
  return db.prepare(`SELECT mcp_grant_epoch FROM workspace_members
    WHERE id=? AND role='owner' AND status='active'`).bind(issuerId).first<number>('mcp_grant_epoch');
}

export async function saveMcpConsent(
  db: D1Database, actorId: string, sessionHash: string, handleHash: string
): Promise<boolean> {
  const [saved] = await db.batch([
    db.prepare(`INSERT INTO workspace_mcp_consents (session_hash,actor_id,handle_hash,mcp_grant_epoch,expires_at)
      SELECT ?2,owner.id,?3,owner.mcp_grant_epoch,${now}+?4 ${liveOwner}
      ON CONFLICT(session_hash,handle_hash) DO UPDATE SET actor_id=excluded.actor_id,
        mcp_grant_epoch=excluded.mcp_grant_epoch,expires_at=excluded.expires_at`)
      .bind(actorId,sessionHash,handleHash,consentLifetimeMs),
    db.prepare(`DELETE FROM workspace_mcp_consents WHERE session_hash=?1 AND handle_hash IN (
      SELECT handle_hash FROM workspace_mcp_consents WHERE session_hash=?1 AND handle_hash<>?2
      ORDER BY expires_at DESC,handle_hash DESC LIMIT 20 OFFSET ?3)`).bind(sessionHash,handleHash,maxSessionConsents-1)
  ]);
  return saved.meta.changes === 1;
}

export function consumeMcpConsent(
  db: D1Database, actorId: string, sessionHash: string, handleHash: string
): Promise<number | null> {
  return db.prepare(`DELETE ${currentConsent} RETURNING mcp_grant_epoch`)
    .bind(actorId,sessionHash,handleHash).first<number>('mcp_grant_epoch');
}

export async function hasMcpConsent(db: D1Database, actorId: string, sessionHash: string, handleHash: string) {
  return Boolean(await db.prepare(`SELECT 1 ${currentConsent}`).bind(actorId,sessionHash,handleHash).first());
}

export function expireMcpConsents(db: D1Database, now: number): D1PreparedStatement {
  return db.prepare(`DELETE FROM workspace_mcp_consents WHERE (session_hash,handle_hash) IN (
    SELECT session_hash,handle_hash FROM workspace_mcp_consents WHERE expires_at<=? ORDER BY expires_at LIMIT 20)`).bind(now);
}
