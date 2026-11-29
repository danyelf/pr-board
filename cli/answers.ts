// The owner's answers in words, as the watcher prints them for the session that handed the work over.
import { OWNER_NAME } from '../src/shared/config.ts';
import { itemKey, recordNumber, type AnswerRow, type WorkRecord } from '../src/shared/work.ts';

/** What a session does for a rebase request, printed with it for the watcher and the Mac service's prompt alike. */
const REBASE_STEPS = [
  `${OWNER_NAME} pressed "Rebase on the Mac" because the PR has fallen behind its base branch since prep. Prep was handed off, so do only this:`,
  '1) Fetch, then rebase the PR\'s branch onto its base branch (origin/<base>) in this worktree.',
  '2) If there are conflicts: resolve them only when the resolution is mechanical (both sides kept, nothing to choose between). Otherwise run git rebase --abort and end with pr-status set --gate prep --state paused and a --question naming the conflicting files and the choice to make.',
  '3) Install dependencies if the worktree needs them, then typecheck and run the tests. If they fail, push nothing and end paused with a question saying what failed.',
  '4) Push with git push --force-with-lease.',
  '5) After resolving conflicts, post a short PR comment listing the files whose conflicts you resolved and how. After a clean rebase, no comment and no new review.',
  '6) End with pr-status set --gate prep --state handed-off, so the board takes the new head commit and checks the PR again. The --ask says what happened, such as "Rebased onto main, no conflicts; tests pass", or names the files whose conflicts it resolved.',
];

/** The item, each question with the choice made, the approval if any, and the note, indented. */
export function describe(record: WorkRecord, answers: AnswerRow[]): string {
  // The work as the session knows it: the PR when there is one, otherwise the issue.
  const lines = [itemKey(record.repo, recordNumber(record))];
  for (const a of answers) {
    for (const q of record.questions) {
      const choice = a.choices[String(q.n)];
      if (choice !== undefined) lines.push(`  ${q.n}. ${q.text} → ${choice}`);
    }
    if (a.approval) lines.push(`  Approval: ${a.approval}`);
    if (a.rebase && a.version === record.version) lines.push('  Rebase request:', ...REBASE_STEPS.map((s) => `    ${s}`));
    // A status written since the press means the PR is no longer as it was when prep was handed off.
    if (a.rebase && a.version !== record.version) lines.push('  Rebase request to an earlier status, which no longer applies: don\'t rebase for it');
    if (a.note) lines.push(`  Note: ${a.note.split('\n').join('\n    ')}`);
  }
  return lines.join('\n');
}
