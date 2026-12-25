// Names and values several parts of the board have to agree on. Each lives here once.
import { OWNER_NAME } from './config.ts';

export const LABEL_ON_OWNER = `on ${OWNER_NAME.toLowerCase()}`;
export const LABEL_PARKED = 'parked';
export const LABEL_IN_PROGRESS = 'in-progress';
export const LABEL_GATE_DESIGN = 'gate: design';
export const LABEL_GATE_IMPLEMENTATION = 'gate: implementation';
export const LABEL_GATE_PREP = 'gate: prep';
export const LABEL_READY_TO_MERGE = 'ready to merge';

/** The last choice on every question. Means: none of these; the note says what to do. */
export const OTHER_SEE_NOTE = 'other: see note';

// The asks written by code rather than by a session, so the board and the service can tell them apart.
/** Written as an answer is claimed by a session, before it is woken. */
export const WORKING_ASK = 'Working on your answers';
/** Written when the Mac service claims an answer and starts a session for it. */
export const SERVICE_WORKING_ASK = 'A Mac session is working on your answers';
/** Written when that session ended without handing the item on; it hands it to the owner. */
export const GAVE_UP_ASK = 'A Mac session gave up on your answers';
/** Written when the owner frees the answers a silent session claimed, so the Mac service starts a fresh one. */
export const START_AGAIN_ASK = 'You asked to start again; waiting for a Mac session';
/** Written when the Mac service stopped one of its sessions while the item was still marked as working; it hands it to the owner. */
export const STOPPED_ASK = 'The Mac service stopped the session before it finished';

/** The longest note an answer may carry. */
export const NOTE_MAX = 2000;

export const DAY_MS = 24 * 60 * 60 * 1000;

/** How long an answer may wait to be claimed before the board says nobody has, unless a live session is working on the item. */
export const PICKUP_GRACE_MS = 10 * 60 * 1000;

/** The longest the Mac service lets a session run, however busy, unless its config says otherwise. */
export const SESSION_LIMIT_MS = 4 * 60 * 60 * 1000;

/** How long the Mac service lets a session's transcript go without a new entry before it stops the session, unless its config says otherwise. */
export const SESSION_SILENCE_MS = 30 * 60 * 1000;

/**
 * How long a chat session that claimed answers may go with no sign of life (no confirmation, nothing new on GitHub)
 * before the board says it may be stuck.
 */
export const WORKING_STALLS_MS = 60 * 60 * 1000;

/**
 * How long work Claude marked as working may go with nothing written, confirmed or pushed before the board
 * treats the session as gone and hands the card back to the owner.
 */
export const WORKING_GOES_SILENT_MS = 2 * 60 * 60 * 1000;

/** How long the Mac service waits before starting a session for an answer. It must stay below PICKUP_GRACE_MS. */
export const SERVICE_GRACE_MS = 5 * 60 * 1000;

/** How long a request to open a session in Rex waits for the Mac service, so a Mac waking from sleep doesn't open old ones. */
export const REX_REQUEST_EXPIRES_MS = 60 * 60 * 1000;

/** The git config key that marks a repo whose sessions act as Claude's own GitHub account. */
export const CLAUDE_BOT_KEY = 'claude.bot';

/** The Worker and the label setup both cover repos pushed to within this many days. */
export const REPO_WINDOW_DAYS = 60;

/**
 * Text that other tools write, and that the board looks for. If one of them changes its wording,
 * the board stops seeing it, so the wording is kept here, together, with who writes it.
 */
export const WRITTEN_ELSEWHERE = {
  /** Cloudflare's preview comment on a PR. The capture is the preview address. */
  previewLink: /href='(https:\/\/[^']+)'>Branch Preview URL/,
  /** A line in a PR description, written by Claude, naming the issue the PR is about. */
  refsIssue: /Refs #(\d+)/,
  /** A line in a PR description, written by Claude, naming the PR this one is built on. */
  stackedOn: /Stacked on #(\d+)/i,
};
