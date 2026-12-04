// Times the board's GitHub reads, request by request. Reads only.
import { execSync } from 'node:child_process';
import { fetchFacts, fetchBacklogIssues } from '../../src/worker/github.ts';

const token = execSync('gh auth token').toString().trim();
const t0 = performance.now();
const log: string[] = [];
const timed: typeof fetch = async (input, init) => {
  const start = performance.now();
  const res = await fetch(input, init);
  const text = await res.text();
  const end = performance.now();
  let what = String(input);
  if (what.endsWith('/graphql')) {
    const q = JSON.parse(String(init?.body)).query as string;
    const repos = [...q.matchAll(/repository\(owner: "([^"]+)", name: "([^"]+)"\)/g)].map((m) => `${m[1]}/${m[2]}`);
    what = repos.length ? `graphql ${repos.join(' ')}` : 'graphql repo list';
  } else what = what.replace('https://api.github.com/repos/', 'REST ');
  log.push(`${(start - t0).toFixed(0).padStart(6)} → ${(end - t0).toFixed(0).padStart(6)} ms  (${(end - start).toFixed(0).padStart(5)})  ${text.length.toString().padStart(8)} bytes  ${res.status}  ${what}`);
  return new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers });
};

const want = [
  { repo: 'danyelf/pr-board', numbers: [46] },
  { repo: 'danyelf/torahmap', numbers: [715, 713, 563, 719, 682, 564, 411] },
  ...process.argv.slice(2).map((repo) => ({ repo, numbers: [] as number[] })),
];
const facts = await fetchFacts(token, want, new Date(), timed);
const factsDone = performance.now() - t0;
const backlog = await fetchBacklogIssues(token, ['danyelf/pr-board', 'danyelf/torahmap'], timed);
const allDone = performance.now() - t0;
console.log(log.join('\n'));
console.log(`facts: ${facts.facts.length} items, ${facts.errors.length} errors, done at ${factsDone.toFixed(0)} ms`);
console.log(facts.errors.join('\n'));
console.log(`backlog: ${backlog.repos.length} repos, done at ${allDone.toFixed(0)} ms`);
