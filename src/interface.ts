import type { Filter, NostrEvent, SyncPair } from "nostr-idb";

export interface SyncDifference {
  /** IDs present only in the local database. */
  have: string[];
  /** IDs present only on the remote relay. */
  need: string[];
}

export type NostrDBConfig = {
  /** Array of local relay URLs to connect to in parallel */
  localRelays: string[];
};

/** Main interface for the nostr event store */
export interface IWindowNostrDB {
  /** Add an event to the database */
  add(event: NostrEvent): Promise<boolean>;

  /** Get a single event */
  event(id: string): Promise<NostrEvent | undefined>;

  /** Get the latest version of a replaceable event */
  replaceable(
    kind: number,
    author: string,
    identifier?: string,
  ): Promise<NostrEvent | undefined>;

  /** Count the number of events matching filters */
  count(filters: Filter | Filter[]): Promise<number>;

  /** Check if the database backend supports optional features */
  supports(): Promise<string[]>;

  /** Optional IndexedDB inventory extension; check supports() for "sync-pairs". */
  getSyncPairs?(filters: Filter | Filter[]): Promise<SyncPair[]>;

  /** Compare the selected local database with a remote NIP-77 relay. */
  reconcile?(
    url: string,
    filter: Filter,
    signal?: AbortSignal,
  ): Promise<SyncDifference>;

  /** Get events by filters */
  query(filters: Filter | Filter[]): Promise<NostrEvent[]>;

  /** Subscribe to events in the database based on filters */
  subscribe(filters: Filter | Filter[]): AsyncGenerator<NostrEvent>;
}

export interface IWindowNostrDBPolyfill extends IWindowNostrDB {
  getSyncPairs(filters: Filter | Filter[]): Promise<SyncPair[]>;
  reconcile(
    url: string,
    filter: Filter,
    signal?: AbortSignal,
  ): Promise<SyncDifference>;
  /** Update backend routing configuration at runtime */
  configure(config: Partial<NostrDBConfig>): void;
}

declare global {
  interface Window {
    nostrdbConfig?: Partial<NostrDBConfig>;
    nostrdb: IWindowNostrDB &
      Partial<Pick<IWindowNostrDBPolyfill, "configure">>;
  }
}
