const readIntervalSeconds = 60;

export async function reserveReportRead(db: D1Database, throttleKey: string, now: Date, maxReads = 1) {
  const seconds = Math.floor(now.getTime() / 1000);
  // Share the existing expiry task for request quotas and keep one bucket per instance.
  const reserved = await db.prepare(`
    INSERT INTO login_attempts (key, window_start, attempts) VALUES (?1, ?2, 1)
    ON CONFLICT(key) DO UPDATE SET
      attempts = CASE WHEN login_attempts.window_start <= ?2 - ?3 THEN 1 ELSE login_attempts.attempts + 1 END,
      window_start = CASE WHEN login_attempts.window_start <= ?2 - ?3 THEN ?2 ELSE login_attempts.window_start END
    WHERE login_attempts.window_start <= ?2 - ?3 OR login_attempts.attempts < ?4
    RETURNING window_start
  `).bind(throttleKey,seconds,readIntervalSeconds,maxReads).first<number>('window_start');
  if (reserved !== null) return null;
  const started = await db.prepare('SELECT window_start FROM login_attempts WHERE key = ?')
    .bind(throttleKey).first<number>('window_start');
  return ((started ?? seconds) + readIntervalSeconds) * 1000;
}

export function validReportDeadline(value: number | null | undefined) {
  return value != null && value > 0 && Number.isSafeInteger(value) && Number.isFinite(new Date(value).getTime()) ? value : null;
}

export async function saveReportDeadline(db: D1Database, key: string, deadline: number) {
  // Store the deadline in seconds so the existing quota cleanup expires it after the wait.
  await db.prepare(`
    INSERT INTO login_attempts (key, window_start, attempts) VALUES (?, ?, 1)
    ON CONFLICT(key) DO UPDATE SET window_start = max(login_attempts.window_start, excluded.window_start)
  `).bind(key, Math.ceil(deadline / 1000)).run();
}
