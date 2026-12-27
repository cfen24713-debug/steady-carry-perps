// Durable bot state, written atomically (tmp file + rename) so a crash or
// a machine replacement mid-write can never leave a torn file. The order
// journal records intent before an order is sent; after a restart the bot
// reconciles each journaled client_order_id against the venue before it
// would ever send that id again.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface JournalEntry {
  clientOrderId: string;
  symbol: string;
  side: "buy" | "sell";
  qty: string;
  reason: string;
  intendedAt: string;
  outcome?: string; // filled / partial / refused / replayed, once known
}

export interface BotState {
  nextOrderN: number;
  dayKey: string; // UTC date the day-start equity belongs to
  dayStartEquity: number;
  haltedForDay: string | null; // UTC date a brake fired, if any
  lastRebalanceDay: string | null;
  peakEquity: number;
  startEquity: number;
  journal: JournalEntry[];
  lastSnapshotAt: string | null;
  lastEquity: number | null;
}

export function freshState(equity: number, dayKey: string): BotState {
  return {
    nextOrderN: 1,
    dayKey,
    dayStartEquity: equity,
    haltedForDay: null,
    lastRebalanceDay: null,
    peakEquity: equity,
    startEquity: equity,
    journal: [],
    lastSnapshotAt: null,
    lastEquity: equity,
  };
}

export class StateStore {
  private path: string;
  state: BotState;

  constructor(path: string, initial: BotState) {
    this.path = path;
    if (existsSync(path)) {
      this.state = { ...initial, ...JSON.parse(readFileSync(path, "utf8")) };
    } else {
      this.state = initial;
      this.save();
    }
  }

  save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  /** Allocate the next tagged order id. The counter is persisted before
   *  the id is used, so a crash can skip a number but never reuse one. */
  nextClientOrderId(commit8: string): string {
    const n = this.state.nextOrderN;
    this.state.nextOrderN = n + 1;
    this.save();
    return `mf1.${commit8}.${n}`;
  }

  journalIntent(entry: JournalEntry): void {
    this.state.journal.push(entry);
    // Keep the journal bounded; the venue holds the full record.
    if (this.state.journal.length > 500) {
      this.state.journal = this.state.journal.slice(-500);
    }
    this.save();
  }

  journalOutcome(clientOrderId: string, outcome: string): void {
    const entry = [...this.state.journal]
      .reverse()
      .find((e) => e.clientOrderId === clientOrderId);
    if (entry) entry.outcome = outcome;
    this.save();
  }
}
