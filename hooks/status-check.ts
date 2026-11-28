import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BoardError, boardCall, realBoardDeps, workPath } from '../cli/board.ts';
import type { BoardDeps } from '../cli/board.ts';
import { currentRepo, gh, git, refString } from '../cli/gh.ts';
import type { Deps, Gh, Ref } from '../cli/gh.ts';
import { message } from '../src/shared/helpers.ts';

export interface HookDeps extends Deps {
  git: Gh;
  board: BoardDeps;
  stdin: string;
}

interface Touched extends Ref { kind: 'pr' | 'issue' | 'unknown' }

interface Entry {
  type?: string;
  subtype?: string;
  timestamp?: string;
  cwd?: string;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  message?: { content?: unknown };
}

interface ToolUse { id: string; command: string; cwd: string }

/** The status command Claude is told to run; it sits next to this hook's folder. */
const PR_STATUS_SCRIPT = join(import.meta.dirname, '..', 'cli', 'pr-status.ts');
const VALUE_FLAGS = new Set(['-R', '--repo', '-b', '--body', '-F', '--body-file', '-t', '--title', '-a', '--assignee', '-l', '--label', '-m', '--milestone', '-B', '--base', '-H', '--head', '-r', '--reviewer', '-p', '--project']);

function contentParts(entry: Entry): Record<string, unknown>[] {
  const c = entry.message?.content;
  return Array.isArray(c) ? (c as Record<string, unknown>[]) : [];
}

/** Whether this transcript entry is the owner typing (not a tool result or a system wrapper). */
function isOwnerTyping(entry: Entry): boolean {
  if (entry.type !== 'user' || entry.isMeta || entry.isCompactSummary) return false;
  const c = entry.message?.content;
  if (typeof c === 'string') return !c.trimStart().startsWith('<');
  const parts = contentParts(entry);
  if (parts.some((p) => p.type === 'tool_result')) return false;
  const text = parts.find((p) => p.type === 'text');
  return typeof text?.text === 'string' && !text.text.trimStart().startsWith('<');
}

/** A small shell tokenizer: handles quotes, and returns `;`, `&&`, `||`, `|` and newlines as separators. */
function splitCommands(command: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let word = '';
  let inWord = false;
  let quote: '"' | "'" | null = null;
  const endWord = () => {
    if (inWord) tokens.push(word);
    word = '';
    inWord = false;
  };
  const endSegment = () => {
    endWord();
    if (tokens.length > 0) segments.push(tokens);
    tokens = [];
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < command.length) word += command[++i];
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inWord = true;
    } else if (ch === '\\' && i + 1 < command.length) {
      word += command[++i];
      inWord = true;
    } else if (ch === ';' || ch === '\n' || ch === '|' || ch === '&') {
      endSegment();
    } else if (ch === ' ' || ch === '\t') {
      endWord();
    } else {
      word += ch;
      inWord = true;
    }
  }
  endSegment();
  return segments;
}

function flagValue(tokens: string[], names: string[]): string | null {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (names.includes(t)) return tokens[i + 1] ?? null;
    for (const n of names) if (t.startsWith(`${n}=`)) return t.slice(n.length + 1);
  }
  return null;
}

/** The arguments after `gh pr|issue <subcommand>` that are not flags or the values of flags. */
function positionalArgs(tokens: string[]): string[] {
  const found: string[] = [];
  for (let i = 3; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (VALUE_FLAGS.has(t)) i++;
    else if (!t.startsWith('-')) found.push(t);
  }
  return found;
}

const URL_PATTERN = /github\.com\/([^/\s]+)\/([^/\s]+)\/(pull|issues)\/(\d+)/;

/** Whether an argument names an item: a number, or the address of a PR or issue. */
function namesAnItem(arg: string): boolean {
  return /^\d+$/.test(arg) || URL_PATTERN.test(arg);
}

function fromUrl(url: string): Touched | null {
  const m = URL_PATTERN.exec(url);
  return m ? { owner: m[1]!, repo: m[2]!, n: Number(m[4]), kind: m[3] === 'pull' ? 'pr' : 'issue' } : null;
}

function resultText(entries: Entry[], toolUseId: string): string {
  for (const e of entries) {
    for (const p of contentParts(e)) {
      if (p.type === 'tool_result' && p.tool_use_id === toolUseId) {
        const c = p.content;
        if (typeof c === 'string') return c;
        if (Array.isArray(c)) return c.map((x: { text?: string }) => x.text ?? '').join('\n');
      }
    }
  }
  return '';
}

type Repo = { owner: string; repo: string };

async function repoOf(deps: HookDeps, cwd: string, cache: Map<string, Repo>): Promise<Repo> {
  let repo = cache.get(cwd);
  if (!repo) {
    repo = await currentRepo(deps.gh, cwd);
    cache.set(cwd, repo);
  }
  return repo;
}

async function touchedBy(use: ToolUse, entries: Entry[], deps: HookDeps, cache: Map<string, Repo>): Promise<Touched[]> {
  const found: Touched[] = [];
  let cwd = use.cwd;
  for (const tokens of splitCommands(use.command)) {
    let i = 0;
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i++;
    const t = tokens.slice(i);
    if (t.some((x) => x.endsWith('pr-status.ts'))) continue;
    if (t[0] === 'cd' && t[1]) {
      cwd = t[1].startsWith('/') ? t[1] : join(cwd, t[1]);
      continue;
    }
    if (t[0] === 'gh' && (t[1] === 'pr' || t[1] === 'issue')) {
      const kind = t[1] === 'pr' ? 'pr' : 'issue';
      const sub = t[2];
      if (sub === 'create') {
        const url = fromUrl(resultText(entries, use.id));
        if (url) found.push(url);
        continue;
      }
      const editing = kind === 'pr' ? ['comment', 'edit', 'review'] : ['comment', 'edit'];
      if (!sub || !editing.includes(sub)) continue;
      const positional = positionalArgs(t);
      const target = positional.find(namesAnItem) ?? null;
      const url = target ? fromUrl(target) : null;
      if (url) {
        found.push(url);
        continue;
      }
      const repoFlag = flagValue(t, ['-R', '--repo']);
      const [owner, repo] = repoFlag ? repoFlag.split('/') : Object.values(await repoOf(deps, cwd, cache));
      if (!owner || !repo) continue;
      let n = target ? Number(target) : NaN;
      if (!target && kind === 'pr') {
        // No number given: gh means the PR of the current branch, or of the branch named.
        const branch = positional[0];
        const viewArgs = ['pr', 'view', ...(branch ? [branch] : []), ...(repoFlag ? ['-R', repoFlag] : []), '--json', 'number', '-q', '.number'];
        n = Number((await deps.gh(viewArgs, { cwd })).trim());
      }
      if (Number.isInteger(n) && n > 0) found.push({ owner, repo, n, kind });
    } else if (t[0] === 'gh' && t[1] === 'api') {
      const method = flagValue(t, ['-X', '--method'])?.toUpperCase();
      if (method !== 'PATCH' && method !== 'POST') continue;
      for (const arg of t.slice(2)) {
        const m = /(?:^|\/)repos\/([^/]+)\/([^/]+)\/(pulls|issues)\/(\d+)(?:\/|$|\?)/.exec(arg);
        if (m) {
          found.push({ owner: m[1]!, repo: m[2]!, n: Number(m[4]), kind: m[3] === 'pulls' ? 'pr' : 'unknown' });
          break;
        }
      }
    } else if (t[0] === 'git') {
      let dir = cwd;
      let rest = t.slice(1);
      if (rest[0] === '-C' && rest[1]) {
        dir = rest[1];
        rest = rest.slice(2);
      }
      if (rest[0] !== 'push') continue;
      const positional = rest.slice(1).filter((x) => !x.startsWith('-'));
      const refspec = positional[1];
      let branch = refspec ? (refspec.includes(':') ? refspec.split(':')[1]! : refspec) : '';
      // A push names no PR. If its repo or branch can't be looked up (a remote that isn't GitHub, or a repo gh can't see),
      // it is taken as touching nothing, or every push there would stop the turn.
      try {
        if (!branch || branch === 'HEAD') {
          branch = (await deps.git(['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'])).trim();
        }
        const { owner, repo } = await repoOf(deps, dir, cache);
        const prs = JSON.parse(await deps.gh(['pr', 'list', '--head', branch, '--json', 'number'], { cwd: dir })) as { number: number }[];
        for (const pr of prs) found.push({ owner, repo, n: pr.number, kind: 'pr' });
      } catch {
        continue;
      }
    }
  }
  return found;
}

type Standing = 'ok' | 'no-record' | 'stale';

/** Asks the board whether this item's status was written or confirmed since the turn started. */
async function standing(item: Touched, turnStart: number, deps: HookDeps): Promise<Standing> {
  try {
    const { record } = await boardCall<{ record: { writtenAt: string; confirmedAt: string | null } }>(
      deps.board, 'GET', workPath(item),
    );
    const latest = Math.max(Date.parse(record.writtenAt), record.confirmedAt ? Date.parse(record.confirmedAt) : 0);
    return latest >= turnStart ? 'ok' : 'stale';
  } catch (e) {
    if (e instanceof BoardError && e.status === 404) return 'no-record';
    throw e;
  }
}

/** Whether a branch name says it is for this issue, like `issue-25` or `danyel/issue-25-fix`. */
function branchIsFor(branch: string, n: number): boolean {
  return new RegExp(`(?:^|[^a-z0-9])issue-${n}(?![0-9])`, 'i').test(branch);
}

/** Whether a PR description links this issue with `Closes`, `Fixes` or `Refs #n` (or their other forms). */
function bodyLinks(body: string, n: number): boolean {
  return new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?)\\s+#${n}(?![0-9])`, 'i').test(body);
}

/**
 * Whether an item that would block is still worth asking about. A closed or merged item is not. An open issue with no
 * record is only when work on it looks started: an open PR names it, or a branch named for it exists. When GitHub
 * can't be asked, the item is kept, so the hook blocks rather than letting something through silently.
 */
async function stillOpen(item: Touched, hasRecord: boolean, dirs: string[], deps: HookDeps): Promise<boolean> {
  const repoPath = `repos/${item.owner}/${item.repo}`;
  let isPr: boolean;
  try {
    const issue = JSON.parse(await deps.gh(['api', `${repoPath}/issues/${item.n}`])) as { state?: string; pull_request?: unknown };
    if (issue.state !== 'open') return false;
    isPr = issue.pull_request !== undefined && issue.pull_request !== null;
  } catch {
    return true;
  }
  if (hasRecord || isPr) return true;
  try {
    const prs = JSON.parse(await deps.gh(['pr', 'list', '-R', `${item.owner}/${item.repo}`, '--state', 'open', '--json', 'body,headRefName', '--limit', '100'])) as
      { body?: string; headRefName?: string }[];
    if (prs.some((pr) => bodyLinks(pr.body ?? '', item.n) || branchIsFor(pr.headRefName ?? '', item.n))) return true;
    for (const dir of dirs) {
      const local = await deps.git(['-C', dir, 'branch', '-a', '--format=%(refname:short)']);
      if (local.split('\n').some((b) => branchIsFor(b.trim(), item.n))) return true;
    }
    const remote = JSON.parse(await deps.gh(['api', `${repoPath}/git/matching-refs/heads/issue-${item.n}`])) as { ref?: string }[];
    return remote.some((r) => branchIsFor((r.ref ?? '').replace(/^refs\/heads\//, ''), item.n));
  } catch {
    return true;
  }
}

export async function main(deps: HookDeps): Promise<number> {
  const out = deps.out ?? ((l) => console.log(l));
  const err = deps.err ?? ((l) => console.error(l));
  let input: { transcript_path: string; cwd?: string; stop_hook_active?: boolean };
  try {
    input = JSON.parse(deps.stdin) as typeof input;
  } catch (e) {
    // Without the hook's input it can't tell whether it already blocked once, so blocking could stop every turn.
    err(`status-check: ${message(e).split('\n')[0]}`);
    return 0;
  }
  if (input.stop_hook_active) return 0;
  try {

    const entries = (await readFile(input.transcript_path, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .flatMap((l) => {
        // A line that isn't JSON (one cut short, say) would fail every later turn of the session, so it is skipped.
        try {
          return [JSON.parse(l) as Entry];
        } catch {
          return [];
        }
      });

    let turnStart: number | null = null;
    for (const e of entries) {
      if (e.timestamp && isOwnerTyping(e)) turnStart = Date.parse(e.timestamp);
    }
    if (turnStart === null) return 0;

    // A background notice can wake the session after the turn's last stop. Commands checked at that stop are not
    // checked again, so only those since the later of the owner's message and the last Stop-hook run are read.
    let since = turnStart;
    for (const e of entries) {
      if (e.type === 'system' && e.subtype === 'stop_hook_summary' && e.timestamp) since = Math.max(since, Date.parse(e.timestamp));
    }

    const uses: ToolUse[] = [];
    for (const e of entries) {
      if (e.type !== 'assistant' || !e.timestamp) continue;
      const at = Date.parse(e.timestamp);
      if (at < since) continue;
      for (const p of contentParts(e)) {
        const command = (p.input as { command?: unknown } | undefined)?.command;
        if (p.type === 'tool_use' && p.name === 'Bash' && typeof command === 'string') {
          uses.push({ id: String(p.id), command, cwd: e.cwd ?? input.cwd ?? process.cwd() });
        }
      }
    }

    const cache = new Map<string, Repo>();
    const touched = new Map<string, Touched>();
    for (const use of uses) {
      for (const item of await touchedBy(use, entries, deps, cache)) {
        const ref = refString(item);
        const known = touched.get(ref);
        if (!known || known.kind === 'unknown') touched.set(ref, item);
      }
    }
    if (touched.size === 0) return 0;

    const stale: string[] = [];
    const noRecord: string[] = [];
    for (const [ref, item] of touched) {
      const s = await standing(item, turnStart, deps);
      if (s === 'ok') continue;
      if (input.cwd) {
        try {
          await repoOf(deps, input.cwd, cache);
        } catch {
          // Only used to look for local branches; without it the PRs and the GitHub branches are still looked at.
        }
      }
      const dirs = [...cache].filter(([, r]) => r.owner === item.owner && r.repo === item.repo).map(([dir]) => dir);
      if (!(await stillOpen(item, s === 'stale', dirs, deps))) continue;
      if (s === 'stale') stale.push(ref);
      else noRecord.push(ref);
    }

    const command = `node ${PR_STATUS_SCRIPT} set <ref> --gate … --state …`;
    const lines: string[] = [];
    for (const ref of noRecord) lines.push(`${ref} has no status on the board; run pr-status set.`);
    if (stale.length > 0) lines.push(`You changed ${stale.join(', ')} this turn but didn't update the status on the board.`);
    if (lines.length === 0) return 0;

    out(JSON.stringify({
      decision: 'block',
      reason: `${lines.join(' ')} Run: ${command} (or "ok <ref>" if the status is still right).`,
    }));
    return 0;
  } catch (e) {
    // Whatever went wrong, the turn's statuses went unchecked, so Claude is told once; the retry (stop_hook_active) is let through above.
    // The board's own failures already start with ⚠️ and say what to do.
    const reason = e instanceof BoardError ? e.message : `status-check failed: ${message(e).split('\n')[0]}`;
    out(JSON.stringify({ decision: 'block', reason }));
    return 0;
  }
}

if (import.meta.main) {
  let stdin = '';
  for await (const chunk of process.stdin) stdin += chunk;
  process.exitCode = await main({
    gh, git, stdin,
    board: realBoardDeps(),
  });
}
