import {
  NostrIDB as NostrIDBBackend,
  type Filter,
  type NostrEvent,
} from "nostr-idb";
import type { IWindowNostrDB } from "../interface.js";

/**
 * Wrapper for NostrIDB that implements the IWindowNostrDB interface
 */
export class NostrIDBWrapper implements IWindowNostrDB {
  private backend: NostrIDBBackend<NostrEvent>;

  constructor() {
    this.backend = new NostrIDBBackend();
  }

  async add(event: NostrEvent): Promise<boolean> {
    return this.backend.add(event);
  }

  async event(id: string): Promise<NostrEvent | undefined> {
    return this.backend.event(id);
  }

  async replaceable(
    kind: number,
    author: string,
    identifier?: string,
  ): Promise<NostrEvent | undefined> {
    return this.backend.replaceable(kind, author, identifier);
  }

  async count(filters: Filter | Filter[]): Promise<number> {
    return this.backend.count(filters);
  }

  async supports(): Promise<string[]> {
    const raw = await this.backend.supports();
    return [...raw.filter((f) => f === "search"), "sync-pairs", "reconcile"];
  }

  getSyncPairs(filters: Filter | Filter[]) {
    return this.backend.syncPairs(filters);
  }

  async reconcile(url: string, filter: Filter, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (filter.search)
      throw new Error("IndexedDB does not support search reconciliation");
    const pairs = await this.getSyncPairs(filter);
    const { comparePairs } = await import("./reconciliation.js");
    return comparePairs(url, filter, pairs, signal);
  }

  async query(filters: Filter | Filter[]): Promise<NostrEvent[]> {
    return this.backend.query(filters);
  }

  subscribe(filters: Filter | Filter[]): AsyncGenerator<NostrEvent> {
    return this.backend.subscribe(filters);
  }
}
