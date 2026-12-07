import { DAY_MS, REPO_WINDOW_DAYS, WRITTEN_ELSEWHERE } from '../shared/names.ts';
import type { RepoIssues } from '../shared/backlog.ts';
import { CHECK_STATES, type Facts } from '../shared/facts.ts';
import { message, newest } from '../shared/helpers.ts';
import { itemKey } from '../shared/work.ts';

const GRAPHQL_URL = 'https://api.github.com/graphql';
const REPOS_PER_QUERY = 5;
const MAX_REPOS = 100;
const MAX_COMPARE_CALLS = 20;
const CLOSING_ISSUES_PER_PR = 5;

const REPOS_QUERY = `query {
  viewer {
    repositories(first: ${MAX_REPOS}, ownerAffiliations: [OWNER, COLLABORATOR], orderBy: {field: PUSHED_AT, direction: DESC}) {
      pageInfo { hasNextPage }
      nodes { nameWithOwner pushedAt defaultBranchRef { name } }
    }
  }
}`;


interface RepoNode { nameWithOwner: string; pushedAt: string; defaultBranchRef: { name: string } | null }
/** A list as GitHub sends it. Any part of it can be missing or null if GitHub had a problem. */
interface Connection<T> { pageInfo?: { hasNextPage?: boolean; hasPreviousPage?: boolean } | null; nodes?: (T | null)[] | null }
interface GraphqlResponse<T> { data?: T | null; errors?: { message: string; type?: string; path?: (string | number)[] }[] }

type Report = (message: string) => void;

/** The items in a list, without any null entries. Throws if GitHub sent no list at all. */
function listOf<T>(conn: Connection<T> | null | undefined, what: string): { items: T[]; cutOff: boolean } {
  if (!conn || !Array.isArray(conn.nodes)) throw new Error(`GitHub sent no ${what}`);
  return {
    items: conn.nodes.filter((n): n is T => n !== null && n !== undefined),
    cutOff: conn.pageInfo?.hasNextPage === true || conn.pageInfo?.hasPreviousPage === true,
  };
}

/** Like listOf, and says so when the list came back full. */
function listOfItem<T>(
  conn: Connection<T> | null | undefined, field: string, limit: number, where: string, whatIsLost: string, report: Report,
): T[] {
  const { items, cutOff } = listOf(conn, `${field} for ${where}`);
  if (cutOff) report(`More than ${limit} ${field} on ${where}; ${whatIsLost}`);
  return items;
}

const defaultFetch: typeof fetch = (input, init) => fetch(input, init);

function headersFor(token: string): Record<string, string> {
  return { Authorization: `bearer ${token}`, 'User-Agent': 'pr-board', 'Content-Type': 'application/json' };
}

/** GitHub answered with an error status. */
export class GitHubRefused extends Error {
  readonly status: number;
  // GitHub's own explanation from the response body, when it gave one.
  readonly githubMessage?: string;
  constructor(status: number, statusText: string, githubMessage?: string) {
    super(`GitHub said ${status} ${statusText}${githubMessage ? `: ${githubMessage}` : ''}`);
    this.status = status;
    this.githubMessage = githubMessage;
  }
}

function graphqlWith(token: string, fetchFn: typeof fetch) {
  return async <T>(query: string, variables?: Record<string, unknown>): Promise<GraphqlResponse<T>> => {
    const res = await fetchFn(GRAPHQL_URL, { method: 'POST', headers: headersFor(token), body: JSON.stringify({ query, variables }) });
    if (!res.ok) throw new GitHubRefused(res.status, res.statusText);
    return (await res.json()) as GraphqlResponse<T>;
  };
}

function screenshotsIn(body: string): string[] {
  const urls: string[] = [];
  for (const m of body.matchAll(/!\[[^\]]*\]\(\s*<?([^\s)>]+)/g)) urls.push(m[1]);
  for (const m of body.matchAll(/<img\b[^>]*?\bsrc=["']([^"']+)["']/gi)) urls.push(m[1]);
  return urls;
}

/** GitHub's own explanation of a refusal: the message in its JSON, else the start of the body. */
async function refusalMessage(res: Response): Promise<string | undefined> {
  const text = (await res.text().catch(() => '')).trim();
  if (!text) return undefined;
  try {
    const message = (JSON.parse(text) as { message?: unknown }).message;
    if (typeof message === 'string' && message) return message;
  } catch {
    // Not JSON: fall through to the raw text.
  }
  return text.slice(0, 300);
}

// ---------------------------------------------------------------------------
// What GitHub owns: the PRs and issues themselves, their checks, and their labels.
// ---------------------------------------------------------------------------

const FACT_LABELS = 20;
const FACT_COMMENTS = 5;
const FACT_OPEN_PRS_PER_REPO = 50;

const FACT_COMMON_FIELDS = `number title url body createdAt closedAt updatedAt
  labels(first:${FACT_LABELS}){pageInfo{hasNextPage} nodes{name}}`;

// Comments are read only for Cloudflare's preview address. Cloudflare posts that comment when the PR opens and edits
// it on each deploy, so it is among the first few, and only their text is asked for.
const FACT_PR_FIELDS = `${FACT_COMMON_FIELDS}
  comments(first:${FACT_COMMENTS}){nodes{body}}
  isDraft isCrossRepository merged mergeStateStatus reviewDecision headRefName headRefOid baseRefName
  closingIssuesReferences(first:${CLOSING_ISSUES_PER_PR}){nodes{number repository{nameWithOwner}}}
  commits(last:1){nodes{commit{statusCheckRollup{state}}}}`;

interface FactNode {
  __typename?: string;
  number: number; title: string; url: string; body: string | null; createdAt: string; closedAt: string | null; updatedAt: string;
  labels: Connection<{ name: string }> | null;
  comments?: Connection<{ body: string }> | null;
  isDraft?: boolean; isCrossRepository?: boolean; merged?: boolean; mergeStateStatus?: string | null; reviewDecision?: string | null;
  headRefName?: string; headRefOid?: string; baseRefName?: string;
  closingIssuesReferences?: Connection<{ number: number; repository: { nameWithOwner: string } | null }> | null;
  commits?: Connection<{ commit: { statusCheckRollup: { state: string } | null } | null }> | null;
}

interface FactsPending { facts: Facts; base: string; fromFork: boolean }

/** One PR or issue as the board's facts. Throws if a list GitHub should have sent is missing. */
function factsFrom(repo: string, node: FactNode, isPr: boolean, report: Report): Facts {
  const where = itemKey(repo, node.number);
  const labels = listOfItem(node.labels, 'labels', FACT_LABELS, where, 'a board label may be missing', report).map((l) => l.name);
  const body = node.body ?? '';
  const base = {
    repo, number: node.number, title: node.title, url: node.url, labels,
    createdAt: node.createdAt, closedAt: node.closedAt,
    lastActivityAt: newest([node.createdAt, node.updatedAt, ...(node.closedAt ? [node.closedAt] : [])]),
    screenshots: screenshotsIn(body),
  };
  if (!isPr) {
    return {
      ...base, kind: 'issue', merged: false, isDraft: false, headSha: null, headRef: null, baseRef: null, mergeState: null, reviewDecision: null,
      checks: null, behindBase: false, linkedIssue: null, stackedOn: null, stackedOnOpen: false, previewUrl: null,
    };
  }
  const closingRefs = listOf(node.closingIssuesReferences, `closing issues for ${where}`).items;
  const comments = listOf(node.comments, `comments for ${where}`).items;
  const rollup = listOf(node.commits, `commits for ${where}`).items[0]?.commit?.statusCheckRollup?.state ?? null;
  // A closing reference can name an issue in another repo, whose number means nothing here.
  const closing = closingRefs.find((r) => r.repository?.nameWithOwner === repo)?.number;
  const refs = body.match(WRITTEN_ELSEWHERE.refsIssue);
  const stacked = body.match(WRITTEN_ELSEWHERE.stackedOn);
  let previewUrl: string | null = null;
  for (const c of comments) {
    const m = c.body.match(WRITTEN_ELSEWHERE.previewLink);
    if (m) previewUrl = m[1]!;
  }
  return {
    ...base, kind: 'pr', merged: node.merged ?? false, isDraft: node.isDraft ?? false,
    headSha: node.headRefOid ?? null, headRef: node.headRefName ?? null, baseRef: node.baseRefName ?? null,
    mergeState: node.mergeStateStatus ?? null, reviewDecision: node.reviewDecision ?? null,
    checks: rollup !== null && (CHECK_STATES as readonly string[]).includes(rollup) ? (rollup as Facts['checks']) : null,
    behindBase: false,
    linkedIssue: closing ?? (refs ? Number(refs[1]) : null),
    stackedOn: stacked ? Number(stacked[1]) : null, stackedOnOpen: false,
    previewUrl,
  };
}

type Graphql = ReturnType<typeof graphqlWith>;

interface BatchRead {
  errors: string[];
  repos: {
    name: string;
    /** The repo's open PRs, when the first pass read them. */
    open: Set<number> | null;
    found: FactsPending[];
    /** Listed numbers that are PRs but not among the open PRs read, so the second pass reads them in full. */
    prsToRead: number[];
  }[];
}

/**
 * One GraphQL query for up to REPOS_PER_QUERY repos. The first pass (`firstPass`) reads each repo's open PRs and its
 * listed numbers, but of a listed PR only that it is one. The second pass reads its listed numbers as PRs in full.
 */
async function readBatch(graphql: Graphql, batch: { name: string; listed: number[] }[], firstPass: boolean): Promise<BatchRead> {
  const errors: string[] = [];
  const listedPr = firstPass ? '... on PullRequest { number }' : `... on PullRequest { ${FACT_PR_FIELDS} }`;
  const aliases = batch.map(({ name, listed }, k) => {
    const [owner, repo] = name.split('/');
    const openPrs = firstPass
      ? `  openPrs: pullRequests(first: ${FACT_OPEN_PRS_PER_REPO}, states: OPEN, orderBy: {field: UPDATED_AT, direction: DESC}) { pageInfo { hasNextPage } nodes { ${FACT_PR_FIELDS} } }\n`
      : '';
    const items = listed.map((n) => `  i${n}: issueOrPullRequest(number: ${n}) { __typename ${listedPr} ... on Issue { ${FACT_COMMON_FIELDS} } }`);
    return `r${k}: repository(owner: "${owner}", name: "${repo}") {\n${openPrs}${items.join('\n')}\n}`;
  });
  const res = await graphql<Record<string, Record<string, unknown> | null>>(`query {\n${aliases.join('\n')}\n}`);
  const failed = new Map<string, string>();
  for (const err of res.errors ?? []) {
    const alias = err.path?.[0];
    const name = typeof alias === 'string' && /^r\d+$/.test(alias) ? batch[Number(alias.slice(1))]?.name : undefined;
    const item = err.path?.[1];
    if (name && typeof item === 'string' && /^i\d+$/.test(item)) errors.push(`Couldn't read ${name}#${item.slice(1)}: ${err.message}`);
    else if (name) { if (!failed.has(name)) failed.set(name, err.message); }
    else errors.push(`GitHub said: ${err.message}`);
  }
  for (const [name, message] of failed) errors.push(`Couldn't read ${name}: ${message}`);

  const repos: BatchRead['repos'] = [];
  batch.forEach(({ name }, k) => {
    const data = res.data?.[`r${k}`];
    if (!data) return;
    // A repo whose data is incomplete is left out whole, with a line saying so, rather than half shown.
    const repoErrors: string[] = [];
    const report: Report = (m) => repoErrors.push(m);
    try {
      const found: FactsPending[] = [];
      let open: Set<number> | null = null;
      if (firstPass) {
        const prs = listOf(data.openPrs as Connection<FactNode> | null, 'list of open PRs');
        if (prs.cutOff) report(`More than ${FACT_OPEN_PRS_PER_REPO} open PRs in ${name}; some may be missing from this page`);
        open = new Set<number>();
        for (const pr of prs.items) {
          open.add(pr.number);
          found.push({ facts: factsFrom(name, pr, true, report), base: pr.baseRefName ?? '', fromFork: pr.isCrossRepository === true });
        }
      }
      const prsToRead: number[] = [];
      for (const [key, value] of Object.entries(data)) {
        const node = value as FactNode | null;
        if (!/^i\d+$/.test(key) || !node) continue;
        const isPr = node.__typename === 'PullRequest';
        if (isPr && firstPass) {
          if (!open!.has(node.number)) prsToRead.push(node.number);
          continue;
        }
        found.push({ facts: factsFrom(name, node, isPr, report), base: node.baseRefName ?? '', fromFork: node.isCrossRepository === true });
      }
      repos.push({ name, open, found, prsToRead });
      errors.push(...repoErrors);
    } catch (e) {
      errors.push(`Couldn't read ${name}: ${message(e)}`);
    }
  });
  return { errors, repos };
}

/**
 * Sets behindBase on each PR whose base branch has commits its branch lacks, in one GraphQL query for all of them.
 * Returns a line for each PR it couldn't compare.
 */
async function compareWithBase(graphql: Graphql, prs: FactsPending[]): Promise<string[]> {
  if (prs.length === 0) return [];
  const byRepo = new Map<string, FactsPending[]>();
  for (const p of prs) byRepo.set(p.facts.repo, [...(byRepo.get(p.facts.repo) ?? []), p]);
  const groups = [...byRepo.values()];
  const aliases = groups.map((group, k) => {
    const [owner, repo] = group[0]!.facts.repo.split('/');
    const refs = group.map((p, j) =>
      `  c${j}: ref(qualifiedName: ${JSON.stringify(`refs/heads/${p.base}`)}) { compare(headRef: ${JSON.stringify(p.facts.headRef ?? '')}) { behindBy } }`);
    return `r${k}: repository(owner: "${owner}", name: "${repo}") {\n${refs.join('\n')}\n}`;
  });
  const failed = (p: FactsPending) => `Couldn't compare ${p.facts.repo}#${p.facts.number} with ${p.base}`;
  let res: GraphqlResponse<Record<string, Record<string, { compare: { behindBy: number } | null } | null> | null>>;
  try {
    res = await graphql(`query {\n${aliases.join('\n')}\n}`);
  } catch {
    return prs.map(failed);
  }
  const errors: string[] = [];
  groups.forEach((group, k) => group.forEach((p, j) => {
    const behind = res.data?.[`r${k}`]?.[`c${j}`]?.compare?.behindBy;
    if (typeof behind === 'number') p.facts.behindBase = behind > 0;
    else errors.push(failed(p));
  }));
  return errors;
}

/**
 * What GitHub says about PRs and issues. `want` names the repos to read and the numbers to read in each:
 * a repo is read if it was pushed to within REPO_WINDOW_DAYS or is listed. Each repo gives its open PRs,
 * and every listed number is read too, whether it is an issue or a PR, open or closed.
 */
export async function fetchFacts(
  token: string,
  want: { repo: string; numbers: number[] }[],
  now: Date,
  fetchFn: typeof fetch = defaultFetch,
): Promise<{ facts: Facts[]; errors: string[] }> {
  const errors: string[] = [];
  const graphql = graphqlWith(token, fetchFn);

  try {
    const reposRes = await graphql<{ viewer: { repositories: Connection<RepoNode> } }>(REPOS_QUERY);
    const repoList = reposRes.data?.viewer?.repositories;
    if (!repoList || !Array.isArray(repoList.nodes)) {
      return { facts: [], errors: [reposRes.errors?.[0]?.message ?? 'GitHub sent no repositories'] };
    }
    const nodes = listOf(repoList, 'repositories').items;
    const recent = nodes.filter((r) => now.getTime() - Date.parse(r.pushedAt) <= REPO_WINDOW_DAYS * DAY_MS);
    if (repoList.pageInfo?.hasNextPage && recent.length === nodes.length) {
      errors.push(`More than ${MAX_REPOS} repositories; some recently active ones may be missing`);
    }

    const numbersIn = new Map<string, Set<number>>(recent.map((r) => [r.nameWithOwner, new Set<number>()]));
    for (const w of want) {
      const set = numbersIn.get(w.repo) ?? new Set<number>();
      for (const n of w.numbers) set.add(n);
      numbersIn.set(w.repo, set);
    }
    const repos = [...numbersIn.keys()];

    // The first pass reads each repo's open PRs, and the listed numbers that are issues. A listed number that is a PR
    // is usually among the open PRs already, so the first pass only asks whether it is one; the PRs that aren't
    // (merged, closed, or past the first page of open PRs) are read in full in a second pass.
    const batchesOf = <T>(list: T[]) => Array.from({ length: Math.ceil(list.length / REPOS_PER_QUERY) }, (_, i) => list.slice(i * REPOS_PER_QUERY, (i + 1) * REPOS_PER_QUERY));
    const first = await Promise.all(batchesOf(repos).map((batch) =>
      readBatch(graphql, batch.map((name) => ({ name, listed: [...numbersIn.get(name)!] })), true)));
    const pending = new Map<string, FactsPending>();
    const openByRepo = new Map<string, Set<number>>();
    const take = (batches: BatchRead[]) => {
      for (const b of batches) {
        errors.push(...b.errors);
        for (const r of b.repos) {
          if (r.open) openByRepo.set(r.name, r.open);
          for (const p of r.found) {
            const key = itemKey(r.name, p.facts.number);
            if (!pending.has(key)) pending.set(key, p);
          }
        }
      }
    };
    take(first);

    // Only so many PRs can be compared with their base. PRs from forks are skipped, since their branches aren't in this repo.
    // The comparison runs alongside the second pass, so it covers the open PRs of the first: a listed PR past the
    // first page of open PRs isn't compared. A repo with that many open PRs uses up MAX_COMPARE_CALLS anyway.
    const open = [...pending.values()].filter((p) => p.facts.kind === 'pr' && p.facts.closedAt === null && !p.fromFork);
    const toCheck = open.slice(0, MAX_COMPARE_CALLS);
    const leftOver = first.flatMap((b) => b.repos).filter((r) => r.prsToRead.length > 0).map((r) => ({ name: r.name, listed: r.prsToRead }));
    const [second, compareErrors] = await Promise.all([
      Promise.all(batchesOf(leftOver).map((batch) => readBatch(graphql, batch, false))),
      compareWithBase(graphql, toCheck),
    ]);
    take(second);
    errors.push(...compareErrors);
    if (open.length > toCheck.length) errors.push(`Didn't check ${open.length - toCheck.length} PRs against their base branch`);

    const all = [...pending.values()];
    for (const { facts } of all) {
      if (facts.stackedOn !== null) facts.stackedOnOpen = openByRepo.get(facts.repo)?.has(facts.stackedOn) ?? false;
    }

    return { facts: all.map((p) => p.facts), errors };
  } catch (e) {
    if (e instanceof GitHubRefused) return { facts: [], errors: [e.message] };
    throw e;
  }
}

const BACKLOG_ISSUES = 100;
const BACKLOG_LABELS = 20;

/**
 * Each repo's open issues with their labels, for the backlog's counts. A repo with more open issues than one
 * list holds comes back marked incomplete; one that can't be read is left out, with a line in the errors.
 */
export async function fetchBacklogIssues(
  token: string, repos: string[], fetchFn: typeof fetch = defaultFetch,
): Promise<{ repos: RepoIssues[]; errors: string[] }> {
  const errors: string[] = [];
  const out: RepoIssues[] = [];
  if (repos.length === 0) return { repos: out, errors };
  const graphql = graphqlWith(token, fetchFn);
  const valid = repos.filter((r) => /^[\w.-]+\/[\w.-]+$/.test(r));
  for (const bad of repos.filter((r) => !valid.includes(r))) errors.push(`Couldn't read the backlog of ${bad}: not a repo name`);
  const aliases = valid.map((name, k) => {
    const [owner, repo] = name.split('/');
    return `r${k}: repository(owner: "${owner}", name: "${repo}") {
  issues(states: OPEN, first: ${BACKLOG_ISSUES}, orderBy: {field: CREATED_AT, direction: DESC}) { pageInfo { hasNextPage } nodes { number labels(first: ${BACKLOG_LABELS}) { nodes { name } } } }
}`;
  });
  try {
    const res = await graphql<Record<string, { issues: Connection<{ number: number; labels: Connection<{ name: string }> | null }> } | null>>(`query {\n${aliases.join('\n')}\n}`);
    for (const err of res.errors ?? []) errors.push(`Couldn't read a backlog: ${err.message}`);
    valid.forEach((name, k) => {
      const data = res.data?.[`r${k}`];
      if (!data) return;
      try {
        const { items, cutOff } = listOf(data.issues, `open issues of ${name}`);
        out.push({ repo: name, complete: !cutOff, issues: items.map((i) => ({ number: i.number, labels: listOf(i.labels, 'labels').items.map((l) => l.name) })) });
      } catch (e) {
        errors.push(`Couldn't read the backlog of ${name}: ${message(e)}`);
      }
    });
  } catch (e) {
    errors.push(`Couldn't read the backlogs: ${message(e)}`);
  }
  return { repos: out, errors };
}

/** A repo's address in GitHub's REST API. */
const repoUrl = (repo: string) => `https://api.github.com/repos/${repo.split('/').map(encodeURIComponent).join('/')}`;

/**
 * Adds and removes labels on a PR or issue. Removing a label the item doesn't have is not an error.
 * Throws if GitHub refuses anything else.
 */
export async function setLabels(
  token: string, f: Facts, add: string[], remove: string[], fetchFn: typeof fetch = defaultFetch,
): Promise<void> {
  const base = `${repoUrl(f.repo)}/issues/${f.number}/labels`;
  if (add.length > 0) {
    const res = await fetchFn(base, { method: 'POST', headers: headersFor(token), body: JSON.stringify({ labels: add }) });
    if (!res.ok) throw new GitHubRefused(res.status, res.statusText, await refusalMessage(res));
  }
  for (const label of remove) {
    const res = await fetchFn(`${base}/${encodeURIComponent(label)}`, { method: 'DELETE', headers: headersFor(token) });
    if (!res.ok && res.status !== 404) throw new GitHubRefused(res.status, res.statusText, await refusalMessage(res));
  }
}

/** Posts a comment on a PR or issue and returns its id. Throws if GitHub refuses. */
export async function postComment(token: string, repo: string, n: number, body: string, fetchFn: typeof fetch = defaultFetch): Promise<number> {
  const res = await fetchFn(`${repoUrl(repo)}/issues/${n}/comments`, { method: 'POST', headers: headersFor(token), body: JSON.stringify({ body }) });
  if (!res.ok) throw new GitHubRefused(res.status, res.statusText, await refusalMessage(res));
  return ((await res.json()) as { id: number }).id;
}

/** Replaces the text of a comment. Throws if GitHub refuses. */
export async function editComment(token: string, repo: string, id: number, body: string, fetchFn: typeof fetch = defaultFetch): Promise<void> {
  const res = await fetchFn(`${repoUrl(repo)}/issues/comments/${id}`, { method: 'PATCH', headers: headersFor(token), body: JSON.stringify({ body }) });
  if (!res.ok) throw new GitHubRefused(res.status, res.statusText, await refusalMessage(res));
}
