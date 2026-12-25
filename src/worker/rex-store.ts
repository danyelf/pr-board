// The owner's requests to open a session in Rex, one per item at most.
import { REX_REQUEST_KEPT_MS, isWaiting, type RexAsk, type RexRequest } from '../shared/rex.ts';
import { findWork, type Db, type ItemRef } from './store.ts';

/** Every request kept, waiting or failed. */
export async function rexRequests(db: Db): Promise<RexRequest[]> {
  const { results } = await db.prepare('SELECT repo, number, asked_at, failure FROM rex_request').all<{ repo: string; number: number; asked_at: string; failure: string | null }>();
  return results.map((r) => ({ repo: r.repo, number: r.number, askedAt: r.asked_at, failure: r.failure }));
}

/** Records the owner's press, in place of an earlier one for the item, and drops the ones too old to keep. */
export async function askRex(db: Db, ref: ItemRef, now: Date): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM rex_request WHERE asked_at < ?').bind(new Date(now.getTime() - REX_REQUEST_KEPT_MS).toISOString()),
    db.prepare('INSERT OR REPLACE INTO rex_request (repo, number, asked_at, failure) VALUES (?, ?, ?, NULL)').bind(ref.repo, ref.n, now.toISOString()),
  ]);
}

/** The requests that wait for the Mac service, oldest first. */
export async function waitingRex(db: Db, now: Date): Promise<RexAsk[]> {
  const waiting = (await rexRequests(db)).filter((r) => isWaiting(r, now)).sort((a, b) => a.askedAt.localeCompare(b.askedAt));
  const out: RexAsk[] = [];
  for (const r of waiting) out.push({ repo: r.repo, number: r.number, record: await findWork(db, { repo: r.repo, n: r.number }) });
  return out;
}

/** Takes a waiting request off the board, so it is acted on once. True when this call took it. */
export async function takeRex(db: Db, ref: ItemRef): Promise<boolean> {
  const { results } = await db.prepare('DELETE FROM rex_request WHERE repo = ? AND number = ? AND failure IS NULL RETURNING number').bind(ref.repo, ref.n).all();
  return results.length > 0;
}

/** Keeps why a taken request came to nothing, unless the owner has pressed again since. */
export async function rexFailed(db: Db, ref: ItemRef, failure: string, now: string): Promise<void> {
  await db.prepare('INSERT INTO rex_request (repo, number, asked_at, failure) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING').bind(ref.repo, ref.n, now, failure).run();
}
