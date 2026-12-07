// The one comment posted on GitHub when a piece of work ends, drawn from its history.
import { BOARD_URL, OWNER_NAME } from '../shared/config.ts';
import { GATE_NAMES } from '../shared/work.ts';
import { historyPath, pickQuestion, type HistoryEntry, type RecordHistoryView } from '../shared/history.ts';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Nov 28", in UTC so the text doesn't depend on the machine's time zone. */
function shortDate(iso: string): string {
  const d = new Date(iso);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/**
 * Text that came from Claude or the owner is shown as plain words on one line. It must not notify anyone, so every @
 * gets a zero-width space after it; nor point at another item, so a # or GH- before a digit gets one too, and so does
 * github.com, which GitHub would otherwise turn into a link that marks the item linked to. `&`, `<` and `>` are
 * escaped so an HTML comment can't hide the rest and a tag can't render, and line breaks become spaces so a note
 * can't end its bullet or start a heading.
 */
const quiet = (s: string) => s
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/@/g, '@​')
  .replace(/#(?=\d)/g, '#​')
  .replace(/\b(GH-)(?=\d)/gi, '$1​')
  .replace(/github\.com/gi, 'github​.com')
  .replace(/\r\n|\r|\n/g, ' ');

const rounds = (n: number) => `${n} ${n === 1 ? 'round' : 'rounds'}`;

function lines(entry: HistoryEntry): string[] {
  if (entry.kind === 'status') {
    const label = entry.state === 'paused' ? 'Asked' : entry.state === 'handed-off' ? 'Handed off' : 'Status';
    const out = [`- ${label}: ${quiet(entry.ask)}`];
    if (entry.backReason) out.push(`- Sent back: ${quiet(entry.backReason)}`);
    return out;
  }
  if (entry.kind === 'answer') {
    const out = entry.picks.map((p) => {
      const how = p.tookDefault === null ? '' : p.tookDefault ? ' (the default)' : ` (the default was ${quiet(p.defaultChoice ?? '')})`;
      return `- ${quiet(pickQuestion(p))} → **${quiet(p.choice)}**${how}`;
    });
    if (entry.approval) out.push(`- → **${quiet(entry.approval)}**`);
    if (entry.note) out.push(`- ${OWNER_NAME}'s note: "${quiet(entry.note)}"`);
    return out;
  }
  return [];
}

export function commentBody(h: RecordHistoryView, max = 65_000): string {
  const all = h.rounds.map((r) => ({
    text: [`#### ${GATE_NAMES[r.gate]} · ${shortDate(r.at)}`, '', ...r.entries.flatMap(lines)].join('\n'),
  }));
  const lastEntry = h.rounds.at(-1)?.entries.at(-1);
  const first = h.rounds[0] ? shortDate(h.rounds[0].at) : shortDate(h.startedAt);
  const last = shortDate(h.endedAt ?? lastEntry?.at ?? h.startedAt);
  const head = `**PR Board: the decisions on this work** (${rounds(h.rounds.length)}, ${first} to ${last})`;
  const foot = `Full history: ${BOARD_URL}${historyPath(h.repo, h.number)}`;

  const build = (dropped: number) => [
    head,
    ...(dropped > 0 ? [`_${dropped} earlier ${dropped === 1 ? 'round is' : 'rounds are'} on the history page._`] : []),
    ...all.slice(dropped).map((r) => r.text),
    foot,
  ].join('\n\n');

  let dropped = 0;
  let body = build(dropped);
  while (body.length > max && dropped < all.length) body = build(++dropped);
  return body;
}
