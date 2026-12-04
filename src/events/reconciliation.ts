import { RelayPool, type NegentropyReadStore } from "applesauce-relay";
import type { Filter, SyncPair } from "nostr-idb";
import {
  forkJoin,
  fromEvent,
  lastValueFrom,
  map,
  NEVER,
  reduce,
  takeUntil,
  throwIfEmpty,
  timeout,
} from "rxjs";
import type { SyncDifference } from "../interface.js";

const remotePool = new RelayPool();

function compare(
  pool: RelayPool,
  url: string,
  filter: Filter,
  pairs: SyncPair[],
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const abort = signal
    ? fromEvent(signal, "abort").pipe(map(() => signal.throwIfAborted()))
    : NEVER;
  // Relay.negentropy accepts {id, created_at}[] at runtime (buildStorageVector),
  // but applesauce-relay 7.2 types that overload as full NostrEvent[].
  return pool
    .relay(url)
    .negentropy(pairs as NegentropyReadStore, filter)
    .pipe(
      timeout({ each: 30_000 }),
      takeUntil(abort),
      throwIfEmpty(
        () => new Error("Relay closed before reconciliation completed"),
      ),
      reduce(
        (diff: SyncDifference, round) => {
          for (const id of round.have) diff.have.push(id);
          for (const id of round.need) diff.need.push(id);
          return diff;
        },
        { have: [], need: [] },
      ),
    );
}

export function comparePairs(
  url: string,
  filter: Filter,
  pairs: SyncPair[],
  signal?: AbortSignal,
) {
  return lastValueFrom(compare(remotePool, url, filter, pairs, signal));
}

export async function compareRelays(
  pool: RelayPool,
  localUrls: string[],
  url: string,
  filter: Filter,
  signal?: AbortSignal,
): Promise<SyncDifference> {
  // An empty initiator learns every matching ID in `need`, without any REQs.
  // forkJoin tears down sibling negotiations if any participant fails.
  const inventories = await lastValueFrom(
    forkJoin(
      [...new Set([url, ...localUrls])].map((peer) =>
        compare(pool, peer, filter, [], signal),
      ),
    ),
  );
  const remote = new Set(inventories[0]!.need);
  const local = new Set<string>(localUrls.includes(url) ? remote : []);
  for (const inventory of inventories.slice(1))
    for (const id of inventory.need) local.add(id);
  return {
    have: [...local].filter((id) => !remote.has(id)),
    need: [...remote].filter((id) => !local.has(id)),
  };
}
