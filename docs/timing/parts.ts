// Times the open-PR query for one repo with parts of the field list left out, to see which part costs the time. Reads only.
import { execSync } from 'node:child_process';

const token = execSync('gh auth token').toString().trim();
const repo = process.argv[2] ?? 'danyelf/torahmap';
const [owner, name] = repo.split('/');

const common = 'number title url body createdAt closedAt updatedAt labels(first:20){pageInfo{hasNextPage} nodes{name}} comments(last:20){pageInfo{hasPreviousPage} nodes{author{login} body}}';
const pr = 'isDraft isCrossRepository merged mergeStateStatus reviewDecision headRefName headRefOid baseRefName closingIssuesReferences(first:5){nodes{number repository{nameWithOwner}}} commits(last:1){nodes{commit{statusCheckRollup{state}}}}';
const full = `${common} ${pr}`;

const variants: Record<string, string> = {
  'as today': full,
  'no comments': full.replace('comments(last:20){pageInfo{hasPreviousPage} nodes{author{login} body}}', ''),
  'comments, preview only': full.replace('comments(last:20){pageInfo{hasPreviousPage} nodes{author{login} body}}', 'comments(last:20){nodes{bodyText}}'),
  'nothing heavy': full.replace('comments(last:20){pageInfo{hasPreviousPage} nodes{author{login} body}}', '').replace('mergeStateStatus ', '').replace(/commits\(last:1\).*$/, ''),
  'no body': full.replace(' body createdAt', ' createdAt'),
  'no mergeStateStatus': full.replace('mergeStateStatus ', ''),
  'no checks rollup': full.replace(/commits\(last:1\).*$/, ''),
  'numbers only': 'number',
};

async function time(label: string, fields: string): Promise<void> {
  const query = `query { repository(owner: "${owner}", name: "${name}") { pullRequests(first: 50, states: OPEN, orderBy: {field: UPDATED_AT, direction: DESC}) { totalCount nodes { ${fields} } } } }`;
  const start = performance.now();
  const res = await fetch('https://api.github.com/graphql', { method: 'POST', headers: { Authorization: `bearer ${token}`, 'User-Agent': 'pr-board-timing', 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) });
  const text = await res.text();
  const ms = performance.now() - start;
  const body = JSON.parse(text) as { data?: { repository?: { pullRequests?: { totalCount?: number } } }; errors?: unknown };
  console.log(`${label.padEnd(22)} ${ms.toFixed(0).padStart(5)} ms  ${text.length.toString().padStart(7)} bytes  ${body.data?.repository?.pullRequests?.totalCount ?? '?'} open PRs${body.errors ? ' ERRORS' : ''}`);
}

for (let round = 0; round < 3; round++) {
  for (const [label, fields] of Object.entries(variants)) await time(label, fields);
  console.log('---');
}
