// The last GitHub read, kept in the board's database: the board answers from it at once, and a fresh read replaces it.
import type { RepoIssues } from '../shared/backlog.ts';
import type { Facts } from '../shared/facts.ts';
import type { Db } from './store.ts';

/** Each repo's open issues, for the backlog's counts, and the lines saying which couldn't be read. */
export interface BacklogRead { repos: RepoIssues[]; errors: string[] }

export interface GithubRead {
  readAt: string;
  /** The items ("owner/repo#N") the facts were asked for. */
  items: string[];
  /** The repos whose backlog was asked for. */
  backlogRepos: string[];
  facts: Facts[];
  errors: string[];
  backlog: BacklogRead;
}

interface Row { read_at: string; asked: string; facts: string; errors: string; backlog: string }

/** The kept read, or null when there is none or it can't be read back. */
export async function keptRead(db: Db): Promise<GithubRead | null> {
  const row = await db.prepare('SELECT read_at, asked, facts, errors, backlog FROM github_read WHERE id = 1').first<Row>();
  if (!row) return null;
  try {
    const asked = JSON.parse(row.asked) as { items?: unknown; backlogRepos?: unknown };
    const facts = JSON.parse(row.facts) as unknown;
    const errors = JSON.parse(row.errors) as unknown;
    const backlog = JSON.parse(row.backlog) as { repos?: unknown; errors?: unknown };
    const lists = [asked.items, asked.backlogRepos, facts, errors, backlog.repos, backlog.errors];
    if (!lists.every(Array.isArray)) return null;
    return {
      readAt: row.read_at, items: asked.items as string[], backlogRepos: asked.backlogRepos as string[],
      facts: facts as Facts[], errors: errors as string[], backlog: backlog as GithubRead['backlog'],
    };
  } catch {
    // A row we can't read is as good as none; the board then reads GitHub and writes a new one.
    return null;
  }
}

/** Replaces the kept read, unless a read begun later is kept already, and marks no fresh read as running. */
export async function keepRead(db: Db, read: GithubRead): Promise<void> {
  await db.prepare(
    `INSERT INTO github_read (id, read_at, asked, facts, errors, backlog, refresh_started_at) VALUES (1, ?, ?, ?, ?, ?, NULL)
     ON CONFLICT (id) DO UPDATE SET read_at = excluded.read_at, asked = excluded.asked, facts = excluded.facts,
       errors = excluded.errors, backlog = excluded.backlog, refresh_started_at = NULL
     WHERE excluded.read_at >= github_read.read_at`,
  ).bind(read.readAt, JSON.stringify({ items: read.items, backlogRepos: read.backlogRepos }), JSON.stringify(read.facts),
    JSON.stringify(read.errors), JSON.stringify(read.backlog)).run();
}

/** Keeps the facts of the kept read but shows these error lines with them, after a fresh read that got nothing. */
export async function keepErrors(db: Db, errors: string[]): Promise<void> {
  await db.prepare('UPDATE github_read SET errors = ? WHERE id = 1').bind(JSON.stringify(errors)).run();
}

/**
 * Marks a fresh read as started, unless one started after `notSince`. True when this caller is the one to run it,
 * so only one runs at a time even when several requests ask at once.
 */
export async function startRefresh(db: Db, now: string, notSince: string): Promise<boolean> {
  const { results } = await db.prepare(
    'UPDATE github_read SET refresh_started_at = ? WHERE id = 1 AND (refresh_started_at IS NULL OR refresh_started_at < ?) RETURNING id',
  ).bind(now, notSince).all<{ id: number }>();
  return results.length === 1;
}
