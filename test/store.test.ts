import { beforeEach, describe, expect, it } from 'vitest';
import { GAVE_UP_ASK, SERVICE_WORKING_ASK, START_AGAIN_ASK, STOPPED_ASK, WORKING_ASK } from '../src/shared/names.ts';
import { Refused, type AnswerInput, type AnswerRow, type SetInput } from '../src/shared/work.ts';
import {
  addAnswer, answersFor, claim, claimComment, commentDone, commentFailed, commentsDue, confirm, endWork, findWork, giveUp, historyFor, importWork, openWork, serviceClaims,
  sessionStopped, setStatus, startAgain, unclaim, unclaimedAnswers, unclaimedOlderThan, type Db,
} from '../src/worker/store.ts';
import { openPickups, openProposals } from '../src/worker/backlog-store.ts';
import { sqliteDb } from './sqlite-d1.ts';

const T0 = '2026-11-20T10:00:00.000Z';
const T1 = '2026-11-20T11:00:00.000Z';
const T2 = '2026-11-20T12:00:00.000Z';
const T3 = '2026-11-20T13:00:00.000Z';
const PR = { repo: 'o/r', n: 5 };

function input(over: Partial<SetInput & { issue: number | null; replaces: number | null }> = {}): SetInput & { issue: number | null; replaces: number | null } {
  return {
    gate: 'design', state: 'paused', ask: 'Which one?', questions: ['Colour? (**red** | green)'], toTest: null, reason: null,
    noDesign: false, headSha: null, isPr: true, issue: null, replaces: null, ...over,
  };
}

function answer(over: Partial<AnswerInput> = {}): AnswerInput {
  return { version: 1, choices: { '1': 'red' }, approval: null, note: '', rebase: false, ...over };
}

async function logs(db: Db, workId: number): Promise<{ actor: string; change: string }[]> {
  return (await db.prepare('SELECT actor, change FROM log WHERE work_id = ? ORDER BY id').bind(workId).all<{ actor: string; change: string }>()).results;
}

let db: Db;
beforeEach(() => {
  db = sqliteDb();
});

describe('setStatus and findWork', () => {
  it('round-trips every field', async () => {
    const { record } = await setStatus(db, PR, input({ issue: 3 }), T0);
    expect(await findWork(db, PR)).toEqual(record);
    expect(record).toEqual({
      id: record.id, repo: 'o/r', issue: 3, pr: 5, hasDesign: true, gate: 'design', state: 'paused', reached: 'design',
      ask: 'Which one?', questions: [{ n: 1, text: 'Colour?', choices: ['red', 'green'], defaultChoice: 'red' }], toTest: null,
      backReason: null, approved: {}, rounds: { design: 0, implementation: 0, prep: 0 }, prepSha: null, version: 1,
      turnSince: T0, writtenAt: T0, confirmedAt: null, startedAt: T0, endedAt: null, endedHow: null, stopHint: null,
    });
  });

  it('returns null for an unknown item', async () => {
    expect(await findWork(db, PR)).toBeNull();
  });

  it('goes up one version on each set', async () => {
    await setStatus(db, PR, input(), T0);
    const { record } = await setStatus(db, PR, input({ state: 'working', questions: [] }), T1);
    expect(record.version).toBe(2);
    expect(record.startedAt).toBe(T0);
    expect(record.writtenAt).toBe(T1);
  });

  it('finds a record by its issue after a PR is attached', async () => {
    const first = await setStatus(db, { repo: 'o/r', n: 3 }, input({ isPr: false }), T0);
    expect(first.record).toMatchObject({ issue: 3, pr: null });
    const attached = await setStatus(db, PR, input({ issue: 3, state: 'working', questions: [] }), T1);
    expect(attached.record).toMatchObject({ id: first.record.id, issue: 3, pr: 5, version: 2 });
    expect((await findWork(db, { repo: 'o/r', n: 3 }))?.id).toBe(first.record.id);
    expect((await findWork(db, PR))?.id).toBe(first.record.id);
  });

  it('gives a second PR naming the same issue a record of its own, and the first PR keeps its record', async () => {
    await setStatus(db, { repo: 'o/r', n: 3 }, input({ isPr: false }), T0);
    const first = await setStatus(db, { repo: 'o/r', n: 4 }, input({ issue: 3, state: 'working', questions: [] }), T1);
    const second = await setStatus(db, { repo: 'o/r', n: 5 }, input({ issue: 3 }), T2);
    expect(second.record.id).not.toBe(first.record.id);
    expect(second.record).toMatchObject({ pr: 5, issue: null });
    expect(await findWork(db, { repo: 'o/r', n: 4 })).toMatchObject({ id: first.record.id, pr: 4, issue: 3 });
    const next = await setStatus(db, { repo: 'o/r', n: 4 }, input({ issue: 3, state: 'paused' }), T3);
    expect(next.record).toMatchObject({ id: first.record.id, version: 3, pr: 4, issue: 3 });
  });

  it('a replaced PR closing doesn\'t end the record', async () => {
    const first = await setStatus(db, { repo: 'o/r', n: 7 }, input(), T0);
    const moved = await setStatus(db, PR, input({ replaces: 7, state: 'working', questions: [] }), T1);
    expect(moved.record).toMatchObject({ id: first.record.id, pr: 5, endedAt: null });
    expect(await findWork(db, { repo: 'o/r', n: 7 })).toBeNull();
    expect((await openWork(db)).records.map((r) => r.id)).toEqual([first.record.id]);
  });

  it('takes over and reopens the record of a replaced PR that was closed before the new status, keeping its approvals', async () => {
    const old = { repo: 'o/r', n: 7 };
    await setStatus(db, old, input({ state: 'handed-off', questions: [] }), T0);
    await addAnswer(db, old, answer({ choices: {}, approval: 'approve, build it' }), T0);
    const first = await findWork(db, old);
    await endWork(db, first!.id, 'closed', T1);
    const moved = await setStatus(db, PR, input({ replaces: 7, gate: 'implementation', state: 'working', questions: [] }), T2);
    expect(moved.record).toMatchObject({ id: first!.id, pr: 5, gate: 'implementation', endedAt: null, endedHow: null });
    expect(moved.record.approved.design).toBe(T0);
  });

  it('does not take over the record of a replaced PR that was merged', async () => {
    const old = { repo: 'o/r', n: 7 };
    const first = await setStatus(db, old, input(), T0);
    await endWork(db, first.record.id, 'merged', T1);
    const fresh = await setStatus(db, PR, input({ replaces: 7 }), T2);
    expect(fresh.record.id).not.toBe(first.record.id);
    expect((await findWork(db, old))).toBeNull();
  });

  it('refuses a status written while the owner approves, so the approval is not wiped out', async () => {
    await setStatus(db, PR, input({ state: 'handed-off', questions: [] }), T0);
    // The owner's approval lands after the status has read the record and before it writes.
    let approved = false;
    const racing: Db = {
      prepare: (sql) => db.prepare(sql),
      batch: async (stmts) => {
        if (!approved) {
          approved = true;
          await addAnswer(db, PR, answer({ choices: {}, approval: 'approve, build it' }), T1);
        }
        return db.batch(stmts);
      },
    };
    await expect(setStatus(racing, PR, input({ state: 'handed-off', questions: [], ask: 'Corrected ask' }), T2)).rejects.toThrow('This work changed');
    const r = await findWork(db, PR);
    expect(r).toMatchObject({ version: 1, ask: 'Which one?' });
    expect(r!.approved.design).toBe(T1);
  });

  it('says it handed over only when the turn moves to the owner', async () => {
    expect((await setStatus(db, PR, input({ state: 'working', questions: [] }), T0)).handedOver).toBe(false);
    expect((await setStatus(db, PR, input({ state: 'paused' }), T1)).handedOver).toBe(true);
    expect((await setStatus(db, PR, input({ state: 'paused' }), T2)).handedOver).toBe(false);
    expect((await setStatus(db, PR, input({ state: 'working', questions: [] }), T3)).handedOver).toBe(false);
  });

  it('hands over on the first status when it is already with the owner', async () => {
    expect((await setStatus(db, PR, input({ state: 'paused' }), T0)).handedOver).toBe(true);
  });

  it('refuses what applySet refuses, and writes nothing', async () => {
    await expect(setStatus(db, PR, input({ state: 'paused', questions: [] }), T0)).rejects.toThrow(Refused);
    expect(await findWork(db, PR)).toBeNull();
  });

  it('keeps ended records out of findWork, and lets the number be used again', async () => {
    const { record } = await setStatus(db, PR, input(), T0);
    await endWork(db, record.id, 'merged', T1);
    expect(await findWork(db, PR)).toBeNull();
    const again = await setStatus(db, PR, input(), T2);
    expect(again.record.id).not.toBe(record.id);
  });

  it('logs the questions and testing notes with each status', async () => {
    const { record } = await setStatus(db, PR, input({ toTest: 'Tried it' }), T0);
    const change = JSON.parse((await logs(db, record.id))[0]!.change);
    expect(change.questions).toEqual([{ n: 1, text: 'Colour?', choices: ['red', 'green'], defaultChoice: 'red' }]);
    expect(change.toTest).toBe('Tried it');
  });

  it('logs the reason only on the status that sends the work back, not on the ones after it', async () => {
    const { record } = await setStatus(db, PR, input({ state: 'handed-off', questions: [] }), T0);
    await addAnswer(db, PR, answer({ choices: {}, approval: 'approve, build it' }), T1);
    await setStatus(db, PR, input({ gate: 'implementation', state: 'working', questions: [] }), T2);
    await setStatus(db, PR, input({ gate: 'design', state: 'paused', reason: 'Wrong shape' }), T3);
    const rows = await logs(db, record.id);
    const change = JSON.parse(rows[rows.length - 1]!.change);
    expect(change.backReason).toBe('Wrong shape');
    await setStatus(db, PR, input({ gate: 'design', state: 'handed-off', questions: [] }), '2026-11-20T14:00:00.000Z');
    const after = await logs(db, record.id);
    expect(JSON.parse(after[after.length - 1]!.change).backReason).toBeNull();
  });
});

describe('confirm', () => {
  it('sets confirmedAt and leaves the version', async () => {
    await setStatus(db, PR, input(), T0);
    const r = await confirm(db, PR, T1);
    expect(r).toMatchObject({ confirmedAt: T1, version: 1 });
  });

  it('throws Refused when there is no record', async () => {
    await expect(confirm(db, PR, T1)).rejects.toThrow(Refused);
  });
});

describe('addAnswer', () => {
  it('stores choices, approval and note', async () => {
    await setStatus(db, PR, input({ state: 'handed-off', questions: [] }), T0);
    const a = await addAnswer(db, PR, answer({ choices: {}, approval: 'approve, build it', note: 'nice' }), T1);
    expect(a).toMatchObject({ version: 1, at: T1, choices: {}, approval: 'approve, build it', note: 'nice', claimedAt: null, claimedBy: null, stateBefore: null, gaveUpAt: null });
    expect((await findWork(db, PR))?.approved).toEqual({ design: T1 });
  });

  it('does not approve a gate for "needs changes"', async () => {
    await setStatus(db, PR, input({ state: 'handed-off', questions: [] }), T0);
    await addAnswer(db, PR, answer({ choices: {}, approval: 'needs changes', note: 'redo' }), T1);
    expect((await findWork(db, PR))?.approved).toEqual({});
  });

  it('stores choices for a paused status', async () => {
    await setStatus(db, PR, input(), T0);
    const a = await addAnswer(db, PR, answer({ choices: { '1': 'green' }, note: 'because' }), T1);
    expect(a.choices).toEqual({ '1': 'green' });
  });

  it('refuses what checkAnswer refuses', async () => {
    await setStatus(db, PR, input(), T0);
    await expect(addAnswer(db, PR, answer({ version: 9 }), T1)).rejects.toThrow('This changed since you opened it');
  });

  it('refuses an item with no open record', async () => {
    await expect(addAnswer(db, PR, answer(), T1)).rejects.toThrow(Refused);
  });

  it('refuses a second answer with choices to one version', async () => {
    await setStatus(db, PR, input(), T0);
    await addAnswer(db, PR, answer(), T1);
    await expect(addAnswer(db, PR, answer({ choices: { '1': 'green' } }), T2)).rejects.toThrow(Refused);
    expect((await openWork(db)).answers).toHaveLength(1);
  });

  it('refuses a second approval to one version, and does not move the approval time', async () => {
    await setStatus(db, PR, input({ state: 'handed-off', questions: [] }), T0);
    await addAnswer(db, PR, answer({ choices: {}, approval: 'approve, build it' }), T1);
    await expect(addAnswer(db, PR, answer({ choices: {}, approval: 'approve, build it' }), T2)).rejects.toThrow(Refused);
    expect((await findWork(db, PR))?.approved).toEqual({ design: T1 });
  });

  it('stores a second note-only answer to the same version', async () => {
    await setStatus(db, PR, input(), T0);
    await addAnswer(db, PR, answer(), T1);
    await addAnswer(db, PR, answer({ choices: {}, note: 'one more thing' }), T2);
    await addAnswer(db, PR, answer({ choices: {}, note: 'and another' }), T3);
    expect((await openWork(db)).answers).toHaveLength(3);
  });

  it('takes a new answer once the version has moved', async () => {
    await setStatus(db, PR, input(), T0);
    await addAnswer(db, PR, answer(), T1);
    await setStatus(db, PR, input(), T2);
    await addAnswer(db, PR, answer({ version: 2 }), T3);
  });
});

describe('claim, unclaim and giveUp', () => {
  async function withTwoAnswers(): Promise<number> {
    const { record } = await setStatus(db, PR, input(), T0);
    await addAnswer(db, PR, answer(), T1);
    await addAnswer(db, PR, answer({ choices: {}, note: 'also' }), T1);
    return record.id;
  }

  it('claims every unclaimed answer and sets the record working', async () => {
    await withTwoAnswers();
    const got = await claim(db, PR, 'session', T2);
    expect(got.answers).toHaveLength(2);
    for (const a of got.answers) expect(a).toMatchObject({ claimedAt: T2, claimedBy: 'session', stateBefore: 'paused' });
    expect(got.record).toMatchObject({ state: 'working', ask: WORKING_ASK, version: 1 });
    expect(await findWork(db, PR)).toEqual(got.record);
  });

  it('uses the service ask for a claim by the service', async () => {
    await withTwoAnswers();
    const got = await claim(db, PR, 'service', T2);
    expect(got.record.ask).toBe(SERVICE_WORKING_ASK);
    expect(got.answers[0]?.claimedBy).toBe('service');
  });

  it('gives nothing to a second claim, and leaves the first claim alone', async () => {
    await withTwoAnswers();
    await claim(db, PR, 'session', T2);
    const second = await claim(db, PR, 'service', T3);
    expect(second.answers).toEqual([]);
    expect(second.record).toMatchObject({ state: 'working', ask: WORKING_ASK });
    expect((await openWork(db)).answers.every((a) => a.claimedBy === 'session')).toBe(true);
  });

  it('claims nothing, and changes nothing, when there are no answers', async () => {
    await setStatus(db, PR, input(), T0);
    const got = await claim(db, PR, 'session', T1);
    expect(got.answers).toEqual([]);
    expect(got.record).toMatchObject({ state: 'paused', ask: 'Which one?' });
  });

  it('throws Refused for an item with no record', async () => {
    await expect(claim(db, PR, 'session', T1)).rejects.toThrow(Refused);
  });

  it('claims an unclaimed answer to an older version, since it may be a note Claude never saw', async () => {
    await setStatus(db, PR, input(), T0);
    await addAnswer(db, PR, answer({ choices: {}, note: 'late thought' }), T1);
    await setStatus(db, PR, input({ ask: 'Again?' }), T2);
    expect((await unclaimedAnswers(db, [PR]))[0]?.answers).toHaveLength(1);
    expect((await unclaimedOlderThan(db, T3))[0]?.answers).toHaveLength(1);
    const got = await claim(db, PR, 'session', T3);
    expect(got.answers).toHaveLength(1);
    expect(got.answers[0]).toMatchObject({ version: 1, claimedAt: T3 });
    expect(got.record).toMatchObject({ state: 'working', ask: WORKING_ASK, version: 2 });
  });

  describe('a late note answering an older version', () => {
    async function lateNote(by: 'session' | 'service'): Promise<number> {
      await setStatus(db, PR, input(), T0);
      const note = await addAnswer(db, PR, answer({ choices: {}, note: 'late thought' }), T1);
      await setStatus(db, PR, input({ ask: 'Again?' }), T2);
      await claim(db, PR, by, T3);
      return note.id;
    }

    it('unclaim restores the record', async () => {
      const id = await lateNote('service');
      expect(await findWork(db, PR)).toMatchObject({ state: 'working', version: 2 });
      await unclaim(db, [id]);
      expect(await findWork(db, PR)).toMatchObject({ state: 'paused', ask: 'Again?', turnSince: T0, version: 2 });
      expect((await unclaimedAnswers(db, [PR]))[0]?.answers).toHaveLength(1);
    });

    it('giveUp hands the record back to the owner', async () => {
      const id = await lateNote('service');
      await giveUp(db, [id], 'h', T3);
      expect(await findWork(db, PR)).toMatchObject({ state: 'paused', ask: GAVE_UP_ASK, turnSince: T3 });
    });

    it('serviceClaims lists the claim', async () => {
      const id = await lateNote('service');
      const got = await serviceClaims(db);
      expect(got).toHaveLength(1);
      expect(got[0]?.answers.map((a) => a.id)).toEqual([id]);
    });

    it('unclaimedOlderThan skips the record while the claim keeps it working', async () => {
      await lateNote('session');
      const second = await addAnswer(db, PR, answer({ version: 2, choices: {}, note: 'more' }), T3);
      expect(second.id).toBeGreaterThan(0);
      expect(await unclaimedOlderThan(db, '2026-11-21T00:00:00.000Z')).toEqual([]);
    });
  });

  it('moves turnSince on a claim, and unclaim puts it back', async () => {
    await withTwoAnswers();
    const got = await claim(db, PR, 'session', T2);
    expect(got.record.turnSince).toBe(T2);
    await unclaim(db, got.answers.map((a) => a.id));
    expect((await findWork(db, PR))?.turnSince).toBe(T0);
  });

  it('moves turnSince when giving up', async () => {
    await withTwoAnswers();
    const got = await claim(db, PR, 'service', T2);
    await giveUp(db, got.answers.map((a) => a.id), 'h', T3);
    expect((await findWork(db, PR))?.turnSince).toBe(T3);
  });

  describe('a note sent while the work is being done', () => {
    async function claimedThenNoted(): Promise<{ first: AnswerRow[]; late: AnswerRow }> {
      await setStatus(db, PR, input(), T0);
      await addAnswer(db, PR, answer(), T1);
      const first = (await claim(db, PR, 'session', T1)).answers;
      const late = await addAnswer(db, PR, answer({ choices: {}, note: 'also, wider' }), T2);
      return { first, late };
    }

    it('is claimed without changing the record, and takes its before-values from the live claim', async () => {
      const { first, late } = await claimedThenNoted();
      const before = await findWork(db, PR);
      const got = await claim(db, PR, 'service', T3);
      expect(got.answers.map((a) => a.id)).toEqual([late.id]);
      expect(got.record).toEqual(before);
      expect(got.answers[0]).toMatchObject({ stateBefore: 'paused', claimedBy: 'service' });
      expect(first[0]?.stateBefore).toBe('paused');
    });

    it('is left to the live claim by the Mac service query', async () => {
      await claimedThenNoted();
      expect(await unclaimedOlderThan(db, T3)).toEqual([]);
      expect(await unclaimedAnswers(db, [PR])).toHaveLength(1);
    });

    it('is left alone by the Mac service query when a session wrote working itself, with no claim', async () => {
      await setStatus(db, PR, input({ state: 'working', questions: [], ask: 'Building it' }), T0);
      await addAnswer(db, PR, answer({ choices: {}, note: 'also, wider' }), T1);
      expect(await unclaimedOlderThan(db, T3)).toEqual([]);
      expect((await unclaimedAnswers(db, [PR]))[0]?.answers).toHaveLength(1);
      await setStatus(db, PR, input({ state: 'paused' }), T2);
      expect((await unclaimedOlderThan(db, T3))[0]?.answers).toHaveLength(1);
    });

    it('is offered to the service once the live claim has been given up', async () => {
      const { first } = await claimedThenNoted();
      await giveUp(db, first.map((a) => a.id), 'h', T2);
      expect((await unclaimedOlderThan(db, T3))[0]?.answers).toHaveLength(1);
    });

    it('giving up the late note alone leaves the first claim\'s record as it is', async () => {
      const { late } = await claimedThenNoted();
      await claim(db, PR, 'service', T3);
      await giveUp(db, [late.id], 'h', T3);
      expect(await findWork(db, PR)).toMatchObject({ state: 'working', ask: WORKING_ASK });
    });

    it('giving up never writes working with the gave-up ask', async () => {
      await setStatus(db, PR, input({ state: 'working', questions: [] }), T0);
      const note = await addAnswer(db, PR, answer({ choices: {}, note: 'hi' }), T1);
      const got = await claim(db, PR, 'service', T2);
      expect(got.answers[0]).toMatchObject({ id: note.id, stateBefore: 'working' });
      expect(got.record.state).toBe('working');
      await giveUp(db, [note.id], 'h', T3);
      expect(await findWork(db, PR)).toMatchObject({ state: 'paused', ask: GAVE_UP_ASK, turnSince: T3 });
    });

    it('giving up restores handed-off when the work was handed off', async () => {
      await setStatus(db, PR, input({ state: 'handed-off', questions: [] }), T0);
      const got0 = await addAnswer(db, PR, answer({ choices: {}, note: 'x' }), T1);
      await claim(db, PR, 'service', T2);
      await giveUp(db, [got0.id], 'h', T3);
      expect(await findWork(db, PR)).toMatchObject({ state: 'handed-off', ask: GAVE_UP_ASK });
    });
  });

  it('unclaim puts the answers back and restores the record\'s state and ask', async () => {
    await withTwoAnswers();
    const got = await claim(db, PR, 'service', T2);
    await unclaim(db, got.answers.map((a) => a.id));
    expect(await findWork(db, PR)).toMatchObject({ state: 'paused', ask: 'Which one?', version: 1 });
    const again = await claim(db, PR, 'session', T3);
    expect(again.answers).toHaveLength(2);
    expect(again.answers[0]).toMatchObject({ claimedAt: T3, claimedBy: 'session' });
  });

  it('giveUp marks the answers with the hint and hands the record back, leaving its how-to-test alone', async () => {
    const { record } = await setStatus(db, PR, input({ toTest: 'open the preview' }), T0);
    await addAnswer(db, PR, answer(), T1);
    const got = await claim(db, PR, 'service', T2);
    await giveUp(db, got.answers.map((a) => a.id), 'output is in /tmp/x.log', T3);
    expect(await findWork(db, PR)).toMatchObject({ id: record.id, state: 'paused', ask: GAVE_UP_ASK, toTest: 'open the preview', version: 1 });
    const { answers } = await openWork(db);
    for (const a of answers) expect(a).toMatchObject({ gaveUpAt: T3, giveUpHint: 'output is in /tmp/x.log' });
  });

  it('takes a second answer with choices after a give-up, and a later claim hands it over', async () => {
    await setStatus(db, PR, input(), T0);
    await addAnswer(db, PR, answer({ choices: { '1': 'red' } }), T1);
    const first = await claim(db, PR, 'service', T1);
    await giveUp(db, first.answers.map((a) => a.id), 'h', T2);
    const again = await addAnswer(db, PR, answer({ choices: { '1': 'green' }, note: 'try again' }), T2);
    expect(again).toMatchObject({ version: 1, choices: { '1': 'green' }, claimedAt: null });
    await expect(addAnswer(db, PR, answer({ choices: { '1': 'red' } }), T3)).rejects.toThrow('already has an answer');
    const got = await claim(db, PR, 'session', T3);
    expect(got.answers.map((a) => a.id)).toEqual([again.id]);
    expect(got.record).toMatchObject({ state: 'working', ask: WORKING_ASK });
  });

  it('does not offer a given-up answer to be claimed again', async () => {
    await withTwoAnswers();
    const got = await claim(db, PR, 'service', T2);
    await giveUp(db, got.answers.map((a) => a.id), 'hint', T3);
    expect((await claim(db, PR, 'session', T3)).answers).toEqual([]);
  });
});

describe('sessionStopped', () => {
  const HINT = 'Stopped because it ran for 4 h. Its transcript: /t.jsonl.';

  it('hands back a record its session marked as working, paused with the hint, and the next status clears the hint', async () => {
    await setStatus(db, PR, input({ state: 'working', questions: [] }), T0);
    expect(await sessionStopped(db, PR, HINT, T1)).toBe(true);
    const r = await findWork(db, PR);
    expect(r).toMatchObject({ state: 'paused', ask: STOPPED_ASK, stopHint: HINT, turnSince: T1, version: 1 });
    expect((await logs(db, r!.id)).at(-1)).toEqual({ actor: 'service', change: JSON.stringify({ stopped: true, hint: HINT }) });
    const { record } = await setStatus(db, PR, input(), T2);
    expect(record.stopHint).toBeNull();
  });

  it('gives up the service’s live claim, handing the record back as before the claim, with the stop ask and hint', async () => {
    await setStatus(db, PR, input({ state: 'handed-off', questions: [] }), T0);
    await addAnswer(db, PR, answer({ choices: {}, approval: 'approve, build it' }), T1);
    const got = await claim(db, PR, 'service', T1);
    expect(await sessionStopped(db, PR, HINT, T2)).toBe(true);
    expect(await findWork(db, PR)).toMatchObject({ state: 'handed-off', ask: STOPPED_ASK, stopHint: HINT });
    const { answers } = await openWork(db);
    expect(answers.find((a) => a.id === got.answers[0]!.id)).toMatchObject({ gaveUpAt: T2, giveUpHint: HINT });
    expect(await serviceClaims(db)).toEqual([]);
  });

  it('keeps the hint through the next claim, and a later give-up clears it', async () => {
    await setStatus(db, PR, input({ state: 'working', questions: [] }), T0);
    await sessionStopped(db, PR, HINT, T1);
    await addAnswer(db, PR, answer({ choices: {}, note: 'carry on' }), T1);
    const got = await claim(db, PR, 'service', T2);
    expect(got.record.stopHint).toBe(HINT);
    await giveUp(db, got.answers.map((a) => a.id), 'h', T3);
    expect(await findWork(db, PR)).toMatchObject({ ask: GAVE_UP_ASK, stopHint: null });
  });

  it('writes no hint when another live claim keeps the record working', async () => {
    await setStatus(db, PR, input(), T0);
    await addAnswer(db, PR, answer(), T1);
    await claim(db, PR, 'session', T1);
    await addAnswer(db, PR, answer({ choices: {}, note: 'also, wider' }), T2);
    await claim(db, PR, 'service', T2);
    expect(await sessionStopped(db, PR, HINT, T3)).toBe(false);
    expect(await findWork(db, PR)).toMatchObject({ state: 'working', stopHint: null });
  });

  it('leaves alone a record the session had handed on, or one not on the board', async () => {
    await setStatus(db, PR, input(), T0);
    expect(await sessionStopped(db, PR, HINT, T1)).toBe(false);
    expect(await findWork(db, PR)).toMatchObject({ state: 'paused', ask: 'Which one?', stopHint: null });
    expect(await sessionStopped(db, { repo: 'o/r', n: 99 }, HINT, T1)).toBe(false);
  });
});

describe('startAgain', () => {
  const T4 = '2026-11-20T14:00:00.000Z';

  async function claimedBySession(): Promise<number> {
    const { record } = await setStatus(db, PR, input(), T0);
    await addAnswer(db, PR, answer(), T1);
    await claim(db, PR, 'session', T2);
    return record.id;
  }

  it('frees the session\'s answers, hands the record back as before the claim, and lets the service pick them up', async () => {
    const id = await claimedBySession();
    await startAgain(db, PR, 1, T3);
    expect(await findWork(db, PR)).toMatchObject({ state: 'paused', ask: START_AGAIN_ASK, turnSince: T3, version: 1 });
    const { answers } = await openWork(db);
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ claimedAt: null, claimedBy: null, stateBefore: null, releasedAt: T3, gaveUpAt: null });
    // The answer's own time is old, so the service's next look finds it straight away.
    expect((await unclaimedOlderThan(db, T3))[0]?.answers.map((a) => a.id)).toEqual([answers[0]!.id]);
    const got = await claim(db, PR, 'service', T4);
    expect(got.answers[0]).toMatchObject({ claimedBy: 'service', stateBefore: 'paused', releasedAt: T3 });
    expect(got.record).toMatchObject({ state: 'working', ask: SERVICE_WORKING_ASK });
    expect((await logs(db, id)).map((l) => l.actor)).toContain('start-again');
  });

  it('frees a note sent while the session was stuck along with the claimed answers', async () => {
    await claimedBySession();
    await addAnswer(db, PR, answer({ choices: {}, note: 'still there?' }), T3);
    await startAgain(db, PR, 1, T4);
    const { answers } = await openWork(db);
    expect(answers.map((a) => a.claimedAt)).toEqual([null, null]);
    expect((await unclaimedOlderThan(db, T4))[0]?.answers).toHaveLength(2);
  });

  it('hands back as handed-off when the claim was made on a handed-off gate', async () => {
    await setStatus(db, PR, input({ state: 'handed-off', questions: [] }), T0);
    await addAnswer(db, PR, answer({ choices: {}, approval: 'approve, build it' }), T1);
    await claim(db, PR, 'session', T2);
    await startAgain(db, PR, 1, T3);
    expect((await findWork(db, PR))?.state).toBe('handed-off');
  });

  it('refuses once the session has written a new status, and leaves it alone', async () => {
    await claimedBySession();
    await setStatus(db, PR, input({ state: 'working', questions: [], ask: 'On it' }), T3);
    await expect(startAgain(db, PR, 1, T4)).rejects.toThrow('This changed since you opened it');
    await expect(startAgain(db, PR, 2, T4)).rejects.toThrow('This changed since you opened it');
    expect(await findWork(db, PR)).toMatchObject({ state: 'working', ask: 'On it' });
  });

  it('refuses when the answers were claimed by the service rather than a session', async () => {
    await setStatus(db, PR, input(), T0);
    await addAnswer(db, PR, answer(), T1);
    await claim(db, PR, 'service', T2);
    await expect(startAgain(db, PR, 1, T3)).rejects.toThrow(Refused);
    expect((await findWork(db, PR))?.ask).toBe(SERVICE_WORKING_ASK);
  });

  it('refuses when nothing is claimed', async () => {
    await setStatus(db, PR, input(), T0);
    await expect(startAgain(db, PR, 1, T1)).rejects.toThrow(Refused);
  });
});

describe('a rebase request', () => {
  /** A PR with no design step taken through to prep handed off; returns the record's version. */
  async function prepped(): Promise<number> {
    await setStatus(db, PR, input({ noDesign: true, gate: 'implementation', state: 'handed-off', questions: [], toTest: 'open it' }), T0);
    await addAnswer(db, PR, answer({ choices: {}, approval: 'looks good, prep for merge' }), T0);
    await claim(db, PR, 'session', T0);
    await setStatus(db, PR, input({ gate: 'prep', state: 'working', questions: [] }), T0);
    const { record } = await setStatus(db, PR, input({ gate: 'prep', state: 'handed-off', questions: [], headSha: 'abc' }), T0);
    return record.version;
  }
  const rebase = (version: number) => answer({ version, choices: {}, note: 'Rebase onto main', rebase: true });

  it('is stored once prep is handed off and kept as a rebase request', async () => {
    const stored = await addAnswer(db, PR, rebase(await prepped()), T1);
    expect(stored).toMatchObject({ rebase: true, note: 'Rebase onto main', choices: {}, approval: null });
  });

  it('is refused before prep is handed off', async () => {
    await setStatus(db, PR, input({ noDesign: true, gate: 'implementation', state: 'handed-off', questions: [], toTest: 'open it' }), T0);
    await expect(addAnswer(db, PR, rebase(1), T1)).rejects.toThrow('There is nothing to rebase here');
  });

  it('is refused a second time while the first is still live, and taken again after a give-up', async () => {
    const version = await prepped();
    await addAnswer(db, PR, rebase(version), T1);
    await expect(addAnswer(db, PR, rebase(version), T2)).rejects.toThrow(Refused);
    const { answers } = await claim(db, PR, 'service', T2);
    await giveUp(db, answers.map((a) => a.id), 'see the log', T2);
    expect((await addAnswer(db, PR, rebase(version), T3)).rebase).toBe(true);
  });

  it('reaches the Mac service at once, without the grace period, while a plain note still waits it out', async () => {
    const version = await prepped();
    await addAnswer(db, PR, rebase(version), T2);
    await setStatus(db, { repo: 'o/r', n: 6 }, input(), T0);
    await addAnswer(db, { repo: 'o/r', n: 6 }, answer({ choices: {}, note: 'a thought' }), T2);
    const got = await unclaimedOlderThan(db, T1);
    expect(got.map((g) => g.record.pr)).toEqual([5]);
    expect(got[0]?.answers.map((a) => a.rebase)).toEqual([true]);
  });

  it('waits out the grace period like any note once a newer status is written', async () => {
    const version = await prepped();
    await addAnswer(db, PR, rebase(version), T2);
    await setStatus(db, PR, input({ gate: 'prep', state: 'paused' }), T2);
    expect(await unclaimedOlderThan(db, T1)).toEqual([]);
  });
});

describe('listing answers', () => {
  it('unclaimedAnswers returns the records of the items asked about that have waiting answers', async () => {
    await setStatus(db, PR, input(), T0);
    await setStatus(db, { repo: 'o/r', n: 6 }, input(), T0);
    await addAnswer(db, PR, answer(), T1);
    const got = await unclaimedAnswers(db, [PR, { repo: 'o/r', n: 6 }, { repo: 'o/r', n: 99 }]);
    expect(got).toHaveLength(1);
    expect(got[0]?.record.pr).toBe(5);
    expect(got[0]?.answers).toHaveLength(1);
  });

  it('unclaimedAnswers finds an item by its issue number', async () => {
    await setStatus(db, { repo: 'o/r', n: 3 }, input({ isPr: false }), T0);
    await setStatus(db, PR, input({ issue: 3 }), T1);
    await addAnswer(db, PR, answer({ version: 2 }), T2);
    expect(await unclaimedAnswers(db, [{ repo: 'o/r', n: 3 }])).toHaveLength(1);
  });

  it('unclaimedOlderThan returns only answers sent before the cutoff', async () => {
    await setStatus(db, PR, input(), T0);
    await setStatus(db, { repo: 'o/r', n: 6 }, input(), T0);
    await addAnswer(db, PR, answer(), T1);
    await addAnswer(db, { repo: 'o/r', n: 6 }, answer(), T3);
    const got = await unclaimedOlderThan(db, T2);
    expect(got.map((g) => g.record.pr)).toEqual([5]);
  });

  it('serviceClaims drops claims whose record version has since moved', async () => {
    await setStatus(db, PR, input(), T0);
    await setStatus(db, { repo: 'o/r', n: 6 }, input(), T0);
    await addAnswer(db, PR, answer(), T1);
    await addAnswer(db, { repo: 'o/r', n: 6 }, answer(), T1);
    await claim(db, PR, 'service', T2);
    await claim(db, { repo: 'o/r', n: 6 }, 'service', T2);
    expect((await serviceClaims(db)).map((c) => c.record.pr).sort()).toEqual([5, 6]);
    await setStatus(db, PR, input({ ask: 'Next' }), T3);
    expect((await serviceClaims(db)).map((c) => c.record.pr)).toEqual([6]);
  });

  it('serviceClaims leaves out session claims and given-up answers', async () => {
    await setStatus(db, PR, input(), T0);
    await setStatus(db, { repo: 'o/r', n: 6 }, input(), T0);
    await addAnswer(db, PR, answer(), T1);
    await addAnswer(db, { repo: 'o/r', n: 6 }, answer(), T1);
    await claim(db, PR, 'session', T2);
    const mine = await claim(db, { repo: 'o/r', n: 6 }, 'service', T2);
    await giveUp(db, mine.answers.map((a) => a.id), 'h', T3);
    expect(await serviceClaims(db)).toEqual([]);
  });

  it('openWork returns open records, the current version\'s answers and the newest given-up answer', async () => {
    const { record } = await setStatus(db, PR, input(), T0);
    const ended = await setStatus(db, { repo: 'o/r', n: 8 }, input(), T0);
    await endWork(db, ended.record.id, 'closed', T1);
    const first = await addAnswer(db, PR, answer(), T1);
    await claim(db, PR, 'service', T2);
    await giveUp(db, [first.id], 'h', T2);
    await setStatus(db, PR, input({ ask: 'Next' }), T3);
    const second = await addAnswer(db, PR, answer({ version: 2 }), T3);
    const got = await openWork(db);
    expect(got.records.map((r) => r.id)).toEqual([record.id]);
    expect(got.answers.map((a) => a.id).sort()).toEqual([first.id, second.id].sort());
  });

  it('reads only open work and its answers, not the whole history', async () => {
    const asked: string[] = [];
    const spy: Db = { ...db, prepare: (sql) => (asked.push(sql), db.prepare(sql)) };
    await openWork(spy);
    await answersFor(spy, 1);
    await serviceClaims(spy);
    await unclaimedOlderThan(spy, T2);
    expect(asked).toHaveLength(5);
    for (const sql of asked) {
      const { results } = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all<{ detail: string }>();
      const plan = results.map((r) => r.detail);
      expect(plan.filter((d) => d.startsWith('SCAN') && !d.includes('USING INDEX work_open')), sql).toEqual([]);
      // Looking for a card's given-up answer must not read all the card's answers again, once for each of them.
      expect(plan.filter((d) => d.startsWith('SEARCH g') && !d.includes('answer_gave_up')), sql).toEqual([]);
    }
  });

  it('reads only the pick-ups, proposals and closing comments still to deal with, not the finished ones', async () => {
    const asked: string[] = [];
    const spy: Db = { ...db, prepare: (sql) => (asked.push(sql), db.prepare(sql)) };
    await openPickups(spy);
    await openProposals(spy);
    await commentsDue(spy);
    expect(asked).toHaveLength(3);
    for (const sql of asked) {
      const { results } = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all<{ detail: string }>();
      // The indexes a scan may go through hold only unfinished rows, and history_start has one row.
      const whole = results.map((r) => r.detail).filter((d) => d.startsWith('SCAN') && !/USING INDEX (pickup_not_done|pickup_open|work_comment_due)$|^SCAN history_start$/.test(d));
      expect(whole, sql).toEqual([]);
    }
  });
});

describe('endWork', () => {
  it('records how and when the work ended, and logs the gate it was in', async () => {
    const { record } = await setStatus(db, PR, input(), T0);
    await endWork(db, record.id, 'merged', T1);
    const row = await db.prepare('SELECT ended_at, ended_how FROM work WHERE id = ?').bind(record.id).first<{ ended_at: string; ended_how: string }>();
    expect(row).toEqual({ ended_at: T1, ended_how: 'merged' });
    expect(JSON.parse((await logs(db, record.id)).at(-1)!.change)).toMatchObject({ ended: 'merged', gate: 'design' });
  });
});

describe('importWork', () => {
  const imported = {
    issue: 3, pr: 5, hasDesign: false, gate: 'implementation' as const, state: 'working' as const, reached: 'implementation' as const,
    ask: 'Building', questions: [], toTest: null, backReason: null, approved: {}, rounds: { design: 0, implementation: 0, prep: 0 },
    prepSha: null, turnSince: T0, writtenAt: T0, startedAt: T0,
  };

  it('stores the record at version 1', async () => {
    const r = await importWork(db, PR, imported, T1);
    expect(r).toMatchObject({ repo: 'o/r', pr: 5, issue: 3, version: 1, endedAt: null, confirmedAt: null });
    expect(await findWork(db, PR)).toEqual(r);
  });

  it('refuses when a record exists', async () => {
    await setStatus(db, PR, input(), T0);
    await expect(importWork(db, PR, imported, T1)).rejects.toThrow(Refused);
  });
});

describe('the log', () => {
  it('gets one row per write, with the right actor', async () => {
    const { record } = await setStatus(db, PR, input(), T0);
    await confirm(db, PR, T1);
    const a = await addAnswer(db, PR, answer(), T1);
    await claim(db, PR, 'session', T2);
    await unclaim(db, [a.id]);
    await claim(db, PR, 'service', T2);
    await giveUp(db, [a.id], 'h', T3);
    await endWork(db, record.id, 'closed', T3);
    expect((await logs(db, record.id)).map((l) => l.actor)).toEqual(['status', 'status', 'answer', 'claim', 'service', 'claim', 'service', 'service']);
  });

  it('logs an import as the switch-over, and a claim that claimed nothing not at all', async () => {
    const r = await importWork(db, PR, {
      issue: null, pr: 5, hasDesign: true, gate: 'design', state: 'working', reached: 'design', ask: 'x', questions: [], toTest: null,
      backReason: null, approved: {}, rounds: { design: 0, implementation: 0, prep: 0 }, prepSha: null, turnSince: T0, writtenAt: T0, startedAt: T0,
    }, T0);
    await claim(db, PR, 'session', T1);
    expect((await logs(db, r.id)).map((l) => l.actor)).toEqual(['switch-over']);
  });

  it('writes nothing when a write is refused', async () => {
    const { record } = await setStatus(db, PR, input(), T0);
    await expect(addAnswer(db, PR, answer({ version: 9 }), T1)).rejects.toThrow(Refused);
    expect(await logs(db, record.id)).toHaveLength(1);
  });
});

describe('historyFor', () => {
  it('returns nothing for an item the board never had', async () => {
    expect(await historyFor(db, PR)).toEqual([]);
  });

  it("returns every log row and every answer, not only the current version's", async () => {
    await setStatus(db, PR, input(), T0);
    await addAnswer(db, PR, answer(), T1);
    await setStatus(db, PR, input({ state: 'handed-off', questions: [] }), T2);
    const history = await historyFor(db, PR);
    expect(history).toHaveLength(1);
    expect(history[0]!.log.map((l) => l.actor)).toEqual(['status', 'answer', 'status']);
    expect(history[0]!.answers).toHaveLength(1);
    expect(history[0]!.log[0]!.change.questions).toBeTruthy();
  });

  it('finds a record by its issue as well as its PR, and ended records too, newest first', async () => {
    const { record } = await setStatus(db, PR, input({ issue: 3 }), T0);
    await endWork(db, record.id, 'closed', T1);
    const second = await setStatus(db, { repo: 'o/r', n: 3 }, input({ isPr: false, issue: null }), T2);
    const history = await historyFor(db, { repo: 'o/r', n: 3 });
    expect(history.map((h) => h.record.id)).toEqual([second.record.id, record.id]);
  });

  it('still finds a record by its old PR number after a replacing PR took it over, once, and only in its repo', async () => {
    const { record } = await setStatus(db, { repo: 'o/r', n: 7 }, input(), T0);
    await setStatus(db, { repo: 'o/r', n: 7 }, input({ state: 'handed-off', questions: [] }), T1);
    await setStatus(db, PR, input({ replaces: 7 }), T2);
    await setStatus(db, { repo: 'x/y', n: 7 }, input(), T2);
    const history = await historyFor(db, { repo: 'o/r', n: 7 });
    expect(history.map((h) => h.record.id)).toEqual([record.id]);
    expect(history[0]!.record.pr).toBe(5);
  });

  it('still finds a record by its issue after it was reopened without it', async () => {
    const { record } = await setStatus(db, { repo: 'o/r', n: 7 }, input({ issue: 3 }), T0);
    await endWork(db, record.id, 'closed', T1);
    await setStatus(db, { repo: 'o/r', n: 3 }, input({ isPr: false, issue: null }), T2);
    await setStatus(db, PR, input({ replaces: 7 }), T3);
    expect((await findWork(db, PR))!.issue).toBeNull();
    const history = await historyFor(db, { repo: 'o/r', n: 3 });
    expect(history.map((h) => h.record.id)).toContain(record.id);
  });
});

describe('the closing comment', () => {
  const startHistory = (at: string) => db.prepare('UPDATE history_start SET at = ?').bind(at).run();

  it('is due only for records that ended since the board began keeping history', async () => {
    await startHistory(T1);
    const before = await setStatus(db, { repo: 'o/r', n: 4 }, input(), T0);
    await endWork(db, before.record.id, 'merged', T0);
    await setStatus(db, { repo: 'o/r', n: 6 }, input(), T0);
    const ended = await setStatus(db, PR, input(), T0);
    await endWork(db, ended.record.id, 'merged', T2);
    expect(await commentsDue(db)).toEqual([{ id: ended.record.id, repo: 'o/r', number: 5, commentId: null, commentNumber: null, endedAt: T2, error: null }]);
  });

  it('can be claimed once, and again only once the claim is stale', async () => {
    await startHistory(T0);
    const { record } = await setStatus(db, PR, input(), T0);
    await endWork(db, record.id, 'merged', T1);
    expect(await claimComment(db, record.id, T1, T2, T1)).toBe(true);
    expect(await claimComment(db, record.id, T1, T2, T1)).toBe(false);
    expect(await claimComment(db, record.id, T1, T3, T3)).toBe(true);
  });

  it('is not claimed for an ended_at the record no longer has', async () => {
    await startHistory(T0);
    const { record } = await setStatus(db, PR, input(), T0);
    await endWork(db, record.id, 'merged', T1);
    expect(await claimComment(db, record.id, T0, T2, T1)).toBe(false);
  });

  it('is no longer due once posted, and due again with its id and item when a reopened record ends again on the same item', async () => {
    await startHistory(T0);
    const { record } = await setStatus(db, PR, input(), T0);
    await endWork(db, record.id, 'closed', T1);
    expect(await claimComment(db, record.id, T1, T1, T0)).toBe(true);
    await commentDone(db, record.id, T1, { commentId: 77, number: 5, endedAt: T1 });
    expect(await commentsDue(db)).toEqual([]);

    // Reopened by hand: the store has no way to reopen a record on its own item.
    await db.prepare('UPDATE work SET ended_at = NULL, ended_how = NULL WHERE id = ?').bind(record.id).run();
    await endWork(db, record.id, 'merged', T3);
    expect(await commentsDue(db)).toEqual([{ id: record.id, repo: 'o/r', number: 5, commentId: 77, commentNumber: 5, endedAt: T3, error: null }]);
    // The claim was cleared when the comment was posted, so the edit can claim it straight away.
    expect(await claimComment(db, record.id, T3, T3, T0)).toBe(true);
  });

  it('says which item the comment is on, when the record has moved to the PR that replaced it', async () => {
    await startHistory(T0);
    const old = { repo: 'o/r', n: 7 };
    const { record } = await setStatus(db, old, input(), T0);
    await endWork(db, record.id, 'closed', T1);
    expect(await claimComment(db, record.id, T1, T1, T0)).toBe(true);
    await commentDone(db, record.id, T1, { commentId: 77, number: 7, endedAt: T1 });

    await setStatus(db, PR, input({ replaces: 7 }), T2);
    expect(await commentsDue(db)).toEqual([]);
    await endWork(db, record.id, 'merged', T3);
    expect(await commentsDue(db)).toEqual([{ id: record.id, repo: 'o/r', number: 5, commentId: 77, commentNumber: 7, endedAt: T3, error: null }]);
  });

  it('a failed post keeps the claim until it is stale and saves the error; a later success clears it', async () => {
    await startHistory(T0);
    const { record } = await setStatus(db, PR, input(), T0);
    await endWork(db, record.id, 'merged', T1);
    expect(await claimComment(db, record.id, T1, T2, T0)).toBe(true);
    await commentFailed(db, record.id, T2, "Couldn't post the closing comment on o/r#5: GitHub said 502");
    expect(await commentsDue(db)).toMatchObject([{ id: record.id, error: "Couldn't post the closing comment on o/r#5: GitHub said 502" }]);
    expect(await claimComment(db, record.id, T1, T2, T1)).toBe(false);
    expect(await claimComment(db, record.id, T1, T3, T3)).toBe(true);
    await commentDone(db, record.id, T3, { commentId: 77, number: 5, endedAt: T1 });
    const row = await db.prepare('SELECT comment_error, comment_claimed_at, comment_id FROM work WHERE id = ?').bind(record.id).first();
    expect(row).toEqual({ comment_error: null, comment_claimed_at: null, comment_id: 77 });
  });

  it('finishes or fails only the claim this load holds', async () => {
    await startHistory(T0);
    const { record } = await setStatus(db, PR, input(), T0);
    await endWork(db, record.id, 'merged', T1);
    expect(await claimComment(db, record.id, T1, T2, T0)).toBe(true);
    // Another load took the claim over as stale.
    expect(await claimComment(db, record.id, T1, T3, T3)).toBe(true);
    await commentFailed(db, record.id, T2, 'old failure');
    await commentDone(db, record.id, T2, { commentId: 66, number: 5, endedAt: T1 });
    const row = await db.prepare('SELECT comment_error, comment_claimed_at, comment_id FROM work WHERE id = ?').bind(record.id).first();
    expect(row).toEqual({ comment_error: null, comment_claimed_at: T3, comment_id: null });
  });
});
