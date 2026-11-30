UPDATE connections SET due_at = 0
WHERE provider_id IN ('supabase','sentry','hetzner','neon','turso','qdrant','postmark') AND status <> 'paused';
