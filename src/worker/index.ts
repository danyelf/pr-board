import type { JWTVerifyGetKey } from 'jose';
import { caller, type Env } from './access.ts';
import { handleApi, type ApiDeps, type FactsResult } from './api.ts';
import { editComment, fetchBacklogIssues, fetchFacts, postComment, setLabels } from './github.ts';
import type { ItemRef } from './store.ts';
import { message } from '../shared/helpers.ts';
import { parseHistoryPath } from '../shared/history.ts';
import { recordNumber, type WorkRecord } from '../shared/work.ts';

export type { Env } from './access.ts';

// Scripts and styles only from the Worker's own address, requests only back to it, images from the web (screenshots), nothing framed.
const POLICY = "default-src 'none'; script-src 'self'; connect-src 'self'; img-src https:; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** The HTML of a page; its script draws everything. */
const shell = (title: string, script: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<link rel="stylesheet" href="/app.css">
<script type="module" src="${script}"></script>
</head>
<body>
<main id="board">Loading…</main>
</body>
</html>
`;

const SHELL = shell('PR Board', '/app.js');
const HISTORY_SHELL = shell('PR Board history', '/history.js');

function withHeaders(res: Response, contentType?: string): Response {
  const headers = new Headers(res.headers);
  if (contentType) headers.set('Content-Type', contentType);
  headers.set('Content-Security-Policy', POLICY);
  headers.set('Cache-Control', 'no-store');
  headers.set('Referrer-Policy', 'same-origin');
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(res.body, { status: res.status, headers });
}

// The part of the Workers execution context this Worker uses.
interface Context { waitUntil(p: Promise<unknown>): void }

// The part of Cloudflare's ExportedHandler this Worker uses, so the tests can type-check without the Workers type definitions.
export interface Handler {
  fetch(req: Request, env: Env, ctx?: Context): Promise<Response>;
}

interface FactsDeps {
  fetchFacts: typeof fetchFacts;
  now: () => Date;
}

/** What to read from GitHub: for each repo, the numbers of the records' items and of the extra items. */
function wanted(records: Pick<WorkRecord, 'repo' | 'pr' | 'issue'>[], extra: ItemRef[]): { repo: string; numbers: number[] }[] {
  const byRepo = new Map<string, Set<number>>();
  const add = (repo: string, n: number) => byRepo.set(repo, (byRepo.get(repo) ?? new Set<number>()).add(n));
  for (const r of records) add(r.repo, recordNumber(r));
  for (const e of extra) add(e.repo, e.n);
  return [...byRepo].map(([repo, set]) => ({ repo, numbers: [...set].sort((a, b) => a - b) }));
}

/** Reads the facts from GitHub. The board keeps the last read itself, in its database. */
export function makeFactsLoader(deps: FactsDeps): ApiDeps['facts'] {
  return async (env, records, extra): Promise<FactsResult> => {
    try {
      return await deps.fetchFacts(env.GITHUB_TOKEN, wanted(records, extra), deps.now());
    } catch (e) {
      return { facts: [], errors: [`Couldn't read GitHub: ${message(e)}`] };
    }
  };
}

/** Reads each repo's open issues for the backlog. */
export function makeBacklogLoader(deps: { fetchBacklogIssues: typeof fetchBacklogIssues }): ApiDeps['backlogIssues'] {
  return async (env, repos) => {
    if (repos.length === 0) return { repos: [], errors: [] };
    try {
      return await deps.fetchBacklogIssues(env.GITHUB_TOKEN, repos);
    } catch (e) {
      return { repos: [], errors: [`Couldn't read the backlogs from GitHub: ${message(e)}`] };
    }
  };
}

interface Deps {
  fetchFacts?: typeof fetchFacts;
  fetchBacklogIssues?: typeof fetchBacklogIssues;
  setLabels?: typeof setLabels;
  postComment?: typeof postComment;
  editComment?: typeof editComment;
  getKey?: JWTVerifyGetKey;
  now?: () => Date;
}

export function makeHandler(deps: Deps = {}): Handler {
  const now = deps.now ?? (() => new Date());
  const loadFacts = makeFactsLoader({ fetchFacts: deps.fetchFacts ?? fetchFacts, now });
  const loadBacklog = makeBacklogLoader({ fetchBacklogIssues: deps.fetchBacklogIssues ?? fetchBacklogIssues });

  return {
    async fetch(req, env, ctx) {
      const url = new URL(req.url);
      if (url.pathname === '/') {
        if (req.method !== 'GET') return withHeaders(new Response('Method not allowed', { status: 405 }));
        // The shell holds no data; the board itself is read through the API.
        return withHeaders(new Response(SHELL), 'text/html; charset=utf-8');
      }
      if (parseHistoryPath(url.pathname)) {
        if (req.method !== 'GET') return withHeaders(new Response('Method not allowed', { status: 405 }));
        return withHeaders(new Response(HISTORY_SHELL), 'text/html; charset=utf-8');
      }
      if (url.pathname.startsWith('/api/')) {
        const who = await caller(req, env, deps.getKey);
        if (!who) return withHeaders(new Response('Not allowed', { status: 403 }));
        const apiDeps: ApiDeps = {
          now,
          facts: loadFacts,
          setLabels: deps.setLabels ?? setLabels,
          waitUntil: (p) => ctx?.waitUntil(p),
          backlogIssues: loadBacklog,
          postComment: deps.postComment ?? postComment,
          editComment: deps.editComment ?? editComment,
        };
        return withHeaders(await handleApi(req, env, who, apiDeps));
      }
      return withHeaders(new Response('Not found', { status: 404 }));
    },
  };
}

export default makeHandler();
