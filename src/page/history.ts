// The history page's entry: reads the item from the address, fetches its history and draws it.
import { parseHistoryPath, type HistoryPage } from '../shared/history.ts';
import { el } from './el.ts';
import { backLink, drawHistory } from './history-draw.ts';

const root = document.getElementById('board')!;

function say(text: string): void {
  root.replaceChildren(el(document, 'p', { class: 'error' }, text), backLink(document));
}

async function load(): Promise<void> {
  const item = parseHistoryPath(location.pathname);
  const query = new URLSearchParams({ repo: item?.repo ?? '', number: String(item?.n ?? '') });
  try {
    const res = await fetch(`/api/history?${query}`, { headers: { Accept: 'application/json' } });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      say(body?.error ?? `The board didn't answer (${res.status}).`);
      return;
    }
    const page = (await res.json()) as HistoryPage;
    document.title = `#${page.number} ${page.title ?? page.repo} · PR Board history`;
    root.replaceChildren(drawHistory(document, page));
  } catch {
    say("Couldn't reach the board.");
  }
}

void load();
