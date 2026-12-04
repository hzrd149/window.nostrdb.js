import type { Filter, NostrEvent } from "nostr-idb";
import {
  catchError,
  defer,
  EMPTY,
  finalize,
  type Observable,
  takeWhile,
  tap,
} from "rxjs";

const BATCH_WINDOW_MS = 20;
const MAX_IN_FLIGHT = 4;
const MAX_BATCH_SIZE = { id: 64, address: 16 };

type LookupType = keyof typeof MAX_BATCH_SIZE;

interface Lookup {
  promise: Promise<NostrEvent | undefined>;
  resolve: (event: NostrEvent | undefined) => void;
  result?: NostrEvent;
}

interface Batch {
  type: LookupType;
  lookups: Map<string, Lookup>;
  filters: Filter[];
  timer: ReturnType<typeof setTimeout>;
}

function addressKey(kind: number, pubkey: string, identifier?: string): string {
  return JSON.stringify([kind, pubkey, identifier]);
}

/** Batches point lookups and shares the dispatch limit across both lookup types. */
export class RelayLookups {
  private open: Partial<Record<LookupType, Batch>> = {};
  private ready: Batch[] = [];
  private pending = {
    id: new Map<string, Lookup>(),
    address: new Map<string, Lookup>(),
  };
  private inFlight = 0;

  constructor(private request: (filters: Filter[]) => Observable<NostrEvent>) {}

  event(id: string): Promise<NostrEvent | undefined> {
    return this.enqueue("id", id);
  }

  replaceable(
    kind: number,
    pubkey: string,
    identifier?: string,
  ): Promise<NostrEvent | undefined> {
    const addressable = kind >= 30_000 && kind < 40_000;
    const replaceable =
      kind === 0 || kind === 3 || (kind >= 10_000 && kind < 20_000);
    if (!replaceable && (!addressable || identifier === undefined)) {
      return Promise.resolve(undefined);
    }

    const d = addressable ? identifier : undefined;
    const filter: Filter = { kinds: [kind], authors: [pubkey], limit: 1 };
    if (d !== undefined) filter["#d"] = [d];
    return this.enqueue("address", addressKey(kind, pubkey, d), filter);
  }

  private enqueue(
    type: LookupType,
    key: string,
    filter?: Filter,
  ): Promise<NostrEvent | undefined> {
    const existing = this.pending[type].get(key);
    if (existing) return existing.promise;

    let batch = this.open[type];
    if (!batch) {
      batch = {
        type,
        lookups: new Map(),
        filters: [],
        timer: setTimeout(() => this.flush(type), BATCH_WINDOW_MS),
      };
      this.open[type] = batch;
    }

    let resolve!: Lookup["resolve"];
    const promise = new Promise<NostrEvent | undefined>((done) => {
      resolve = done;
    });
    const lookup: Lookup = { promise, resolve };
    this.pending[type].set(key, lookup);
    batch.lookups.set(key, lookup);
    if (filter) batch.filters.push(filter);
    if (batch.lookups.size === MAX_BATCH_SIZE[type]) this.flush(type);
    return promise;
  }

  private flush(type: LookupType): void {
    const batch = this.open[type];
    if (!batch) return;
    clearTimeout(batch.timer);
    delete this.open[type];
    this.ready.push(batch);
    this.dispatch();
  }

  private dispatch(): void {
    while (this.inFlight < MAX_IN_FLIGHT) {
      const batch = this.ready.shift();
      if (!batch) return;
      this.inFlight++;
      this.run(batch);
    }
  }

  private run({ type, lookups, filters }: Batch): void {
    if (type === "id")
      filters = [{ ids: [...lookups.keys()], limit: lookups.size }];
    let found = 0;

    defer(() => this.request(filters))
      .pipe(
        tap((event) => {
          if (type === "id") {
            const lookup = lookups.get(event.id);
            if (lookup && !lookup.result) {
              lookup.result = event;
              lookup.resolve(event);
              found++;
            }
            return;
          }

          const d =
            event.kind >= 30_000 && event.kind < 40_000
              ? (event.tags.find(([name]) => name === "d")?.[1] ?? "")
              : undefined;
          const lookup = lookups.get(addressKey(event.kind, event.pubkey, d));
          if (!lookup) return;
          const previous = lookup.result;
          if (
            !previous ||
            event.created_at > previous.created_at ||
            (event.created_at === previous.created_at && event.id < previous.id)
          ) {
            lookup.result = event;
          }
        }),
        // Close exact-ID batches as soon as all IDs are found. Address batches
        // keep collecting across relays until the request completes or times out.
        takeWhile(() => found < lookups.size),
        catchError(() => EMPTY),
        finalize(() => {
          for (const [key, lookup] of lookups) {
            this.pending[type].delete(key);
            lookup.resolve(lookup.result);
          }
          this.inFlight--;
          // Let the previous request's teardown finish before starting another.
          queueMicrotask(() => this.dispatch());
        }),
      )
      .subscribe();
  }
}
