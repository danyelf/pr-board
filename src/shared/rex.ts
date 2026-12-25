// Opening a Claude session in Rex (the owner's terminal app) from a card: the request the board keeps, and what a card shows of it.
import { DAY_MS, REX_REQUEST_EXPIRES_MS } from './names.ts';
import type { WorkRecord } from './work.ts';

export interface RexRequest {
  repo: string;
  number: number;
  /** When the owner asked; for a failed one, when it failed. */
  askedAt: string;
  /** Why the Mac service couldn't open the session; null while the request waits. */
  failure: string | null;
}

/** A waiting request as the Mac service reads it, with the item's open record (null when it has none). */
export interface RexAsk { repo: string; number: number; record: WorkRecord | null }

/** What the cards need to offer the button: the requests, and the repos the Mac service serves. */
export interface RexState { requests: RexRequest[]; repos: string[] }

/** What a card shows. Neither field set: just the button. */
export interface RexOffer {
  /** Set while a request waits for the Mac service. */
  waitingSince: string | null;
  /** Why the last request came to nothing. */
  failure: string | null;
}

export const REX_EXPIRED = "The Mac service didn't get to it in time. Is the Mac awake?";

/** How long a request is kept, so its card can say what came of it. */
export const REX_REQUEST_KEPT_MS = DAY_MS;

const age = (r: RexRequest, now: Date): number => now.getTime() - Date.parse(r.askedAt);

/** Whether the Mac service should still act on the request. */
export const isWaiting = (r: RexRequest, now: Date): boolean => r.failure === null && age(r, now) < REX_REQUEST_EXPIRES_MS;

/** What the card of the item with these numbers offers; null when the Mac service doesn't serve its repo. */
export function rexOffer(state: RexState, repo: string, numbers: (number | null)[], now: Date): RexOffer | null {
  if (!state.repos.includes(repo)) return null;
  const last = state.requests
    .filter((r) => r.repo === repo && numbers.includes(r.number) && age(r, now) < REX_REQUEST_KEPT_MS)
    .sort((a, b) => age(a, now) - age(b, now))[0];
  if (!last) return { waitingSince: null, failure: null };
  return isWaiting(last, now) ? { waitingSince: last.askedAt, failure: null } : { waitingSince: null, failure: last.failure ?? REX_EXPIRED };
}
