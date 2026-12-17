import { describe, expect, it } from 'vitest';
import { buildHistory, historyPath, parseHistoryPath, type HistorySource } from '../src/shared/history.ts';
import { commentBody } from '../src/worker/history-comment.ts';
import type { AnswerRow, WorkRecord } from '../src/shared/work.ts';

const t = (m: number) => `2026-11-20T10:${String(m).padStart(2, '0')}:00.000Z`;

const record: WorkRecord = {
  id: 1, repo: 'o/r', issue: null, pr: 5, hasDesign: true, gate: 'design', state: 'paused', reached: 'design',
  ask: '', questions: [], toTest: null, backReason: null, approved: {}, rounds: { design: 0, implementation: 0, prep: 0 },
  prepSha: null, version: 1, turnSince: t(0), writtenAt: t(0), confirmedAt: null, startedAt: t(0), endedAt: null, endedHow: null, stopHint: null,
};

function answer(over: Partial<AnswerRow>): AnswerRow {
  return {
    id: 1, workId: 1, version: 1, at: t(5), choices: {}, approval: null, note: '', claimedAt: null, claimedBy: null,
    stateBefore: null, gaveUpAt: null, giveUpHint: null, releasedAt: null, rebase: false, ...over,
  };
}

function status(at: string, gate: string, state: string, version: number, extra: Record<string, unknown> = {}) {
  return { at, actor: 'status' as const, change: { from: null, to: { gate, state, version }, ask: 'Asking', issue: null, pr: 5, ...extra } };
}

function source(log: HistorySource['log'], answers: AnswerRow[] = []): HistorySource {
  return { record, log, answers };
}

describe('the history page address', () => {
  it('reads back the item historyPath wrote, and nothing else', () => {
    expect(parseHistoryPath(historyPath('o/r', 12))).toEqual({ repo: 'o/r', n: 12 });
    expect(parseHistoryPath('/history/o/r')).toBeNull();
    expect(parseHistoryPath('/history/o/r/x')).toBeNull();
    expect(parseHistoryPath('/history/o/r/12/more')).toBeNull();
  });
});

describe('buildHistory', () => {
  it('matches an answer to the question it answered by version', () => {
    const questions = [{ n: 2, text: 'Show the Hebrew?', choices: ['no', 'yes'], defaultChoice: 'no' }];
    const view = buildHistory(source([status(t(1), 'design', 'paused', 1, { questions })], [answer({ version: 1, choices: { '2': 'yes' } })]));
    const entry = view.rounds[0]!.entries.find((e) => e.kind === 'answer');
    expect(entry).toMatchObject({ picks: [{ n: 2, question: 'Show the Hebrew?', choice: 'yes', defaultChoice: 'no', tookDefault: false }] });
    expect(view.olderQuestionsLost).toBe(false);
  });

  it('shows an older answer without its question and says so', () => {
    const view = buildHistory(source([status(t(1), 'design', 'paused', 1)], [answer({ version: 1, choices: { '1': 'red' } })]));
    const entry = view.rounds[0]!.entries.find((e) => e.kind === 'answer');
    expect(entry).toMatchObject({ picks: [{ n: 1, question: null, choice: 'red', defaultChoice: null, tookDefault: null }] });
    expect(view.olderQuestionsLost).toBe(true);
  });

  it('groups a status with the answers that follow it, and starts a round when the gate changes', () => {
    const view = buildHistory(source(
      [status(t(1), 'design', 'paused', 1), status(t(3), 'design', 'handed-off', 2), status(t(5), 'implementation', 'working', 3)],
      [answer({ id: 1, version: 1, at: t(2), choices: { '1': 'a' } }), answer({ id: 2, version: 2, at: t(4), approval: 'approve' })],
    ));
    expect(view.rounds.map((r) => r.gate)).toEqual(['design', 'design', 'implementation']);
    expect(view.rounds[0]!.entries.map((e) => e.kind)).toEqual(['status', 'answer']);
  });

  it('skips confirmations and unclaims, and names the end', () => {
    const view = buildHistory(source([
      status(t(1), 'prep', 'working', 1),
      { at: t(2), actor: 'status', change: { confirmed: true, version: 1 } },
      { at: t(3), actor: 'service', change: { unclaimed: [1] } },
      { at: t(4), actor: 'service', change: { ended: 'merged', gate: 'prep', state: 'working' } },
    ]));
    const entries = view.rounds.flatMap((r) => r.entries);
    expect(entries.map((e) => e.kind)).toEqual(['status', 'event']);
    expect(entries[1]).toMatchObject({ text: 'Merged' });
  });

  it('turns a switch-over into a status and describes claims, giving up and starting again', () => {
    const view = buildHistory(source([
      { at: t(1), actor: 'switch-over', change: { imported: { gate: 'design', state: 'handed-off', version: 1 }, ask: 'Imported' } },
      { at: t(2), actor: 'claim', change: { by: 'service', version: 1 } },
      { at: t(3), actor: 'service', change: { gaveUp: [1], hint: 'x' } },
      { at: t(4), actor: 'start-again', change: { released: [1], version: 1 } },
    ]));
    const entries = view.rounds.flatMap((r) => r.entries);
    expect(entries[0]).toMatchObject({ kind: 'status', gate: 'design', ask: 'Imported', questions: null });
    expect(entries.slice(1).map((e) => (e as { text: string }).text)).toEqual([
      'The Mac service picked up the answers', 'The session gave up', 'You started it again on the Mac',
    ]);
  });

  it('shows the reason for a move back on the status that moved back', () => {
    const view = buildHistory(source([
      { at: t(1), actor: 'status', change: { from: null, to: { gate: 'implementation', state: 'working', version: 1 }, ask: 'Building' } },
      { at: t(2), actor: 'status', change: { from: { gate: 'implementation', state: 'working', version: 1 }, to: { gate: 'design', state: 'paused', version: 2 }, ask: 'Back to design', backReason: 'The layout needs another look' } },
      { at: t(3), actor: 'status', change: { from: { gate: 'design', state: 'paused', version: 2 }, to: { gate: 'implementation', state: 'working', version: 3 }, ask: 'Building again', backReason: null } },
      { at: t(4), actor: 'status', change: { from: { gate: 'implementation', state: 'working', version: 3 }, to: { gate: 'prep', state: 'working', version: 4 }, ask: 'Prepping', backReason: null } },
    ]));
    const statuses = view.rounds.flatMap((r) => r.entries).filter((e) => e.kind === 'status');
    expect(statuses.map((e) => e.backReason)).toEqual([null, 'The layout needs another look', null, null]);
    const body = commentBody(view);
    expect(body.split('Sent back:').length - 1).toBe(1);
    expect(body).toContain('- Asked: Back to design\n- Sent back: The layout needs another look');
  });

  it('says when a status reopened a closed record, and which PR it replaces', () => {
    const view = buildHistory(source([
      status(t(1), 'implementation', 'working', 1),
      status(t(2), 'implementation', 'working', 2, { replaces: 7, reopened: true }),
    ]));
    const statuses = view.rounds.flatMap((r) => r.entries).filter((e) => e.kind === 'status');
    expect(statuses.map((e) => [e.replaces, e.reopened])).toEqual([[null, false], [7, true]]);
  });
});
