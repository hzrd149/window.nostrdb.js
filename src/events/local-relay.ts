import { onlyEvents, RelayPool } from "applesauce-relay";
import type { Filter, NostrEvent } from "nostr-idb";
import { catchError, EMPTY, lastValueFrom, toArray } from "rxjs";
import type { IWindowNostrDB } from "../interface.js";
import { RelayLookups } from "./relay-lookups.js";
import { compareRelays } from "./reconciliation.js";

const LOOKUP_TIMEOUT_MS = 10_000;
// Disable early completion after the first EOSE; the pool still settles each relay.
const waitForRelays = () => EMPTY;

export class LocalRelay implements IWindowNostrDB {
  private pool: RelayPool;
  private urls: string[];
  private lookups: RelayLookups;
  private relayInfoCache: Map<string, { supported_nips: number[] }> = new Map();

  constructor(urls: string[]) {
    this.pool = new RelayPool();
    this.urls = urls;
    this.lookups = new RelayLookups((filters) =>
      this.pool.request(this.urls, filters, {
        timeout: LOOKUP_TIMEOUT_MS,
        complete: waitForRelays,
      }),
    );
  }

  /** Check if filters contain search queries */
  private hasSearchFilter(filters: Filter[]): boolean {
    return filters.some((filter) => "search" in filter && filter.search);
  }

  private async getSearchSupportingRelayUrls(): Promise<string[]> {
    const supportedUrls: string[] = [];

    for (const url of this.urls) {
      try {
        let info = this.relayInfoCache.get(url);
        if (!info) {
          const relay = this.pool.relay(url);
          const relayInfo = await relay.getInformation();
          if (relayInfo && relayInfo.supported_nips) {
            info = relayInfo;
            this.relayInfoCache.set(url, info);
          }
        }
        if (info?.supported_nips?.includes(50)) {
          supportedUrls.push(url);
        }
      } catch {
        // Ignore relays that fail to provide info
      }
    }

    return supportedUrls;
  }

  /** Add an event to all relays in parallel */
  async add(event: NostrEvent): Promise<boolean> {
    const results = await this.pool.publish(this.urls, event);
    // Return true if at least one relay accepted the event
    return results.some((res) => res.ok);
  }

  /** Get a single event by its ID */
  event(id: string): Promise<NostrEvent | undefined> {
    return this.lookups.event(id);
  }

  /** Get the latest replaceable event for a given kind, author, and optional identifier */
  replaceable(
    kind: number,
    pubkey: string,
    identifier?: string,
  ): Promise<NostrEvent | undefined> {
    return this.lookups.replaceable(kind, pubkey, identifier);
  }

  /** Count events matching the given filters - try relays one at a time */
  async count(filters: Filter | Filter[]): Promise<number> {
    const filtersArray = Array.isArray(filters) ? filters : [filters];
    // Try relays one at a time until we get a result
    for (const url of this.urls) {
      try {
        const relay = this.pool.relay(url);
        const response = await lastValueFrom(relay.count(filtersArray), {
          defaultValue: undefined,
        });

        // Relay did not respond, try next relay
        if (response == undefined) continue;

        return response.count;
      } catch {
        // Try next relay
        continue;
      }
    }
    // If all relays fail, return 0
    return 0;
  }

  /** Get events matching the given filters from all relays in parallel */
  async query(filters: Filter | Filter[]): Promise<NostrEvent[]> {
    const filtersArray = Array.isArray(filters) ? filters : [filters];
    // If filters contain search, only use relays that support NIP-50
    const targetRelays = this.hasSearchFilter(filtersArray)
      ? await this.getSearchSupportingRelayUrls()
      : this.urls;

    if (targetRelays.length === 0) return [];

    const events = await lastValueFrom(
      this.pool
        .request(targetRelays, filtersArray, { complete: waitForRelays })
        .pipe(
          catchError(() => EMPTY),
          toArray(),
        ),
    );
    // Keep the last arrival first when timestamps are equal.
    return events.reverse().sort((a, b) => b.created_at - a.created_at);
  }

  /** Subscribe to events from all relays in parallel */
  async *subscribe(filters: Filter | Filter[]): AsyncGenerator<NostrEvent> {
    const filtersArray = Array.isArray(filters) ? filters : [filters];
    // If filters contain search, only use relays that support NIP-50
    const targetRelays = this.hasSearchFilter(filtersArray)
      ? await this.getSearchSupportingRelayUrls()
      : this.urls;

    if (targetRelays.length === 0) return;

    // Buffer events received while the consumer is processing
    const queue: NostrEvent[] = [];
    let done = false;
    let resolve: (() => void) | null = null;

    const sub = this.pool
      .subscription(targetRelays, filtersArray)
      .pipe(onlyEvents())
      .subscribe({
        next: (event: NostrEvent) => {
          queue.push(event);
          resolve?.();
          resolve = null;
        },
        error: () => {
          done = true;
          resolve?.();
          resolve = null;
        },
        complete: () => {
          done = true;
          resolve?.();
          resolve = null;
        },
      });

    try {
      while (!done || queue.length > 0) {
        if (queue.length > 0) {
          yield queue.shift()!;
        } else {
          await new Promise<void>((r) => {
            resolve = r;
          });
        }
      }
    } finally {
      sub.unsubscribe();
    }
  }

  /** Check if the database backend supports features */
  async supports(): Promise<string[]> {
    const supportedFeatures: string[] = [];

    // Check if at least one relay supports NIP-50 search
    const searchRelays = await this.getSearchSupportingRelayUrls();
    if (searchRelays.length > 0) {
      supportedFeatures.push("search");
    }

    if (
      this.urls.length &&
      this.urls.every((url) =>
        this.relayInfoCache.get(url)?.supported_nips.includes(77),
      )
    )
      supportedFeatures.push("reconcile");
    return supportedFeatures;
  }

  async reconcile(url: string, filter: Filter, signal?: AbortSignal) {
    if (
      filter.search &&
      (await this.getSearchSupportingRelayUrls()).length !== this.urls.length
    )
      throw new Error(
        "Search reconciliation requires NIP-50 on every local relay",
      );
    return compareRelays(this.pool, this.urls, url, filter, signal);
  }
}
