import { describe, expect, it } from 'vitest';
import { commentBody } from '../src/shared/history-comment.ts';
import type { HistoryEntry, RecordHistoryView } from '../src/shared/history.ts';

const at = (day: number) => `2026-11-${String(day).padStart(2, '0')}T10:00:00.000Z`;

function status(day: number, extra: Partial<Extract<HistoryEntry, { kind: 'status' }>> = {}): HistoryEntry {
  return {
    kind: 'status', at: at(day), gate: 'design', state: 'paused', ask: 'Which one?', questions: null, toTest: null,
    backReason: null, replaces: null, ...extra,
  };
}

function view(rounds: RecordHistoryView['rounds']): RecordHistoryView {
  return { repo: 'o/r', number: 5, startedAt: at(1), endedAt: null, endedHow: null, rounds, olderQuestionsLost: false };
}

describe('commentBody', () => {
  it('lists each pick against its question and says whether it was the default', () => {
    const body = commentBody(view([{
      gate: 'design', at: at(28), entries: [
        status(28),
        {
          kind: 'answer', at: at(28), approval: null, rebase: false, note: 'No nikud',
          picks: [
            { n: 1, question: 'Label size?', choice: 'small', defaultChoice: 'small', tookDefault: true },
            { n: 2, question: 'Show the Hebrew?', choice: 'yes', defaultChoice: 'no', tookDefault: false },
            { n: 3, question: null, choice: 'blue', defaultChoice: null, tookDefault: null },
          ],
        },
      ],
    }]));
    expect(body).toContain('**PR Board: the decisions on this work** (1 rounds, Nov 28 to Nov 28)');
    expect(body).toContain('#### Design · Nov 28');
    expect(body).toContain('- Asked: Which one?');
    expect(body).toContain('- Label size? → **small** (the default)');
    expect(body).toContain('- Show the Hebrew? → **yes** (the default was no)');
    expect(body).toContain('- Question 3 → **blue**');
    expect(body).toContain(`- Sam's note: "No nikud"`);
  });

  it('ends with the link to the history page', () => {
    const body = commentBody(view([{ gate: 'design', at: at(2), entries: [status(2)] }]));
    expect(body.endsWith('Full history: https://board.example.test/history/o/r/5')).toBe(true);
  });

  it('breaks every @ so no one is notified', () => {
    const body = commentBody(view([{
      gate: 'design', at: at(2), entries: [
        status(2, { ask: 'ping @bob' }),
        { kind: 'answer', at: at(3), approval: null, rebase: false, note: 'ask @alice', picks: [] },
      ],
    }]));
    expect(body).toContain('ask @​alice');
    expect(body).not.toContain('@alice');
    expect(body).not.toContain('@bob');
  });

  it('drops the oldest rounds to fit and says how many', () => {
    const rounds = [1, 2, 3, 4, 5].map((d) => ({
      gate: 'design' as const, at: at(d), entries: [status(d, { ask: `Question number ${d} `.repeat(4) })],
    }));
    const body = commentBody(view(rounds), 400);
    expect(body.length).toBeLessThanOrEqual(400);
    expect(body).toMatch(/_\d+ earlier rounds are on the history page\._/);
    expect(body).toContain('Question number 5');
    expect(body).not.toContain('Question number 1');
  });
});
