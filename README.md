# window.nostrdb.js

A browser polyfill for `window.nostrdb`. See the [pinned upstream NIP-DB spec](spec/NIP-DB.md) and the [local draft for optional sync capabilities](spec/sync-draft.md).

## Overview

This library implements the NIP-DB standard interface, allowing web applications to store and query Nostr events locally in the browser without requiring a browser extension. Backend selection is lazy and per-request:

1. **NostrIDB** (default) — events are stored in the browser's IndexedDB via [`nostr-idb`](https://github.com/hzrd149/nostr-idb). This is always the fallback and is used when no local relays are configured.
2. **Local Relay** (opt-in) — if the app sets `localRelays` in its config, each request checks NIP-11 reachability (cached briefly) and routes to those relays when any are available, otherwise falls back to NostrIDB.

No connection attempts are made at import time. Backend modules and local relay probes are loaded lazily the first time a request needs them.

## Features

- Local event storage and lookup (`add`, `event`, `replaceable`, `count`, `query`, `subscribe`, `supports`)
- Local relay pool with NIP-50 search detection
- IndexedDB fallback backend
- TypeScript definitions included

## Installation

### NPM/Bun/Yarn

```bash
npm install window.nostrdb.js
# or
bun add window.nostrdb.js
# or
yarn add window.nostrdb.js
```

### CDN (Script Tag)

```html
<script type="module" src="https://unpkg.com/window.nostrdb.js"></script>
```

The library automatically polyfills `window.nostrdb` when loaded.

## Configuration

Local relay support is **opt-in**. By default the library uses only the NostrIDB backend and makes no network connections. To enable local relay routing at startup, set `window.nostrdbConfig` **before** importing the library.

```typescript
interface NostrDBConfig {
  /** Local relay URLs to route requests to. Empty array (the default) disables the local relay and uses only NostrIDB. */
  localRelays: string[];
}
```

### Default Configuration

```javascript
{
  localRelays: [],
}
```

### Routing Behavior

When `localRelays` is non-empty, each request checks whether the configured relays are reachable via NIP-11, but at most once per minute. The result is cached and reused for subsequent requests within that window. Any reachable relay routes the request to the local relay backend. If none are reachable, the request routes to NostrIDB.

Long-lived subscriptions are bound to whichever backend was chosen when the subscription started. Runtime configuration changes apply to new operations and subscriptions, not subscriptions that are already running.

### Runtime switching

After the polyfill is installed, call `window.nostrdb.configure(...)` to switch backend routing without reloading the page. This clears cached relay availability and creates a new local relay backend for future operations.

```javascript
// Prefer a local relay for future operations when reachable.
window.nostrdb.configure?.({
  localRelays: ["ws://localhost:4869/"],
});

// Switch future operations back to IndexedDB-only mode.
window.nostrdb.configure?.({
  localRelays: [],
});
```

### Examples

#### Enable a single local relay

```javascript
window.nostrdbConfig = {
  localRelays: ["ws://localhost:4869/"],
};

import "window.nostrdb.js";
```

#### Multiple local relays

```javascript
window.nostrdbConfig = {
  localRelays: [
    "ws://localhost:4869/",
    "ws://localhost:8080/",
    "ws://localhost:7777/",
  ],
};

import "window.nostrdb.js";
```

#### HTML script tag

```html
<!DOCTYPE html>
<html>
  <head>
    <script>
      window.nostrdbConfig = {
        localRelays: ["ws://localhost:4869/"],
      };
    </script>
    <script type="module" src="https://unpkg.com/window.nostrdb.js"></script>
  </head>
</html>
```

## Usage

```javascript
import "window.nostrdb.js";

// Add an event
const success = await window.nostrdb.add(nostrEvent);

// Get a specific event by ID
const event = await window.nostrdb.event(eventId);

// Get the latest replaceable event (e.g., profile)
const profile = await window.nostrdb.replaceable(0, pubkey);

// Get a parameterized-replaceable event with identifier
const list = await window.nostrdb.replaceable(30000, pubkey, "mylist");

// Count events matching filters
const count = await window.nostrdb.count({ kinds: [1] });

// Query events
const events = await window.nostrdb.query([{ kinds: [1], authors: [pubkey] }]);

// Subscribe to events (async iterator)
for await (const event of window.nostrdb.subscribe([{ kinds: [1] }])) {
  console.log("New event:", event);
}

// Feature detection
const features = await window.nostrdb.supports();
if (features.includes("search")) {
  const results = await window.nostrdb.query({ kinds: [1], search: "nostr" });
}
```

## API Reference

### Syncing against a remote relay

`reconcile` and `getSyncPairs` are optional extensions. Importing the polyfill
preserves an injected provider, which may implement neither. Check both the
method and its feature token before use. With reconciliation available,
`await window.nostrdb.reconcile(remoteUrl, filter)` returns `{ need, have }`.
`need` contains remote-only event IDs to request; `have` contains local-only
IDs to publish if the app wants bidirectional sync. Reconciliation transfers
no event bodies and does not write to either side.

- **IndexedDB:** `nostr-idb` supplies matching IDs and timestamps, including pending writes, for a normal NIP-77 exchange. Other negentropy implementations can use `await db.getSyncPairs(filter)` directly.
- **Local relays:** NIP-77 exposes IDs but not their timestamps. The polyfill negotiates against an empty set with each participating relay, unions the local IDs, and compares them with the remote IDs. This costs bandwidth proportional to the number of matching IDs, even for identical sets. Use a narrower filter when possible. All participating relays must accept NIP-77; a refusal, disconnect, or timeout rejects the comparison rather than returning a partial inventory. Each relay evaluates the filter (including `limit`) independently.

For an Applesauce receive-only sync, use `createSyncLoader`'s functional `sync`
hook. This example uses the app's `pool` and `eventStore`; the local database
supplies the inventory even if the in-memory store is empty.

```javascript
import { createSyncLoader } from "applesauce-loaders/loaders";
import { bufferCount, concatMap, defer, finalize, from, map } from "rxjs";

const db = window.nostrdb;
const features = await db.supports();
const reconcile = db.reconcile?.bind(db);
if (!reconcile || !features.includes("reconcile")) {
  throw new Error("This local database does not offer NIP-77 reconciliation");
}
const persist = (events$) =>
  events$.pipe(
    concatMap(async (event) => {
      if (!(await db.add(event)))
        throw new Error(`Local write rejected: ${event.id}`);
      return event;
    }),
  );
const load = createSyncLoader({
  eventStore,
  getSupported: (url) => pool.relay(url).getSupported(),
  request: (url, filters, opts) =>
    persist(pool.relay(url).request(filters, opts)),
  sync: (url, filter, opts) =>
    defer(() => {
      const controller = new AbortController();
      return from(reconcile(url, filter, controller.signal)).pipe(
        concatMap(({ need }) => from(need)),
        bufferCount(opts?.batchSize ?? 100),
        concatMap((ids) => persist(pool.relay(url).request([{ ids }], opts))),
        map((event) => ({ type: "received", from: url, event })),
        finalize(() => controller.abort()),
      );
    }),
});

const { events$ } = load({ relays: [remoteUrl], filter: { kinds: [1] } });
events$.subscribe({ next: console.log, error: console.error });
```

The loader may fall back to ordinary paginated event requests when NIP-77 is
unavailable. Call `reconcile()` directly if the app must avoid that fallback.

```typescript
interface IWindowNostrDB {
  /** Add an event to the database */
  add(event: NostrEvent): Promise<boolean>;

  /** Get a single event by ID */
  event(id: string): Promise<NostrEvent | undefined>;

  /** Get the latest version of a replaceable event */
  replaceable(
    kind: number,
    author: string,
    identifier?: string,
  ): Promise<NostrEvent | undefined>;

  /** Count the number of events matching filters */
  count(filters: Filter | Filter[]): Promise<number>;

  /** Check which optional features the backend supports */
  supports(): Promise<string[]>;

  getSyncPairs?(
    filters: Filter | Filter[],
  ): Promise<{ id: string; created_at: number }[]>;
  reconcile?(
    remoteUrl: string,
    filter: Filter,
    signal?: AbortSignal,
  ): Promise<{ have: string[]; need: string[] }>;

  /** Get events by filters */
  query(filters: Filter | Filter[]): Promise<NostrEvent[]>;

  /** Subscribe to events matching the filters */
  subscribe(filters: Filter | Filter[]): AsyncGenerator<NostrEvent>;
}
```

### Known features

- `"search"` — NIP-50 full-text search is supported by at least one backing relay.
- `"sync-pairs"` — the selected backend can supply timestamped pairs (IndexedDB).
- `"reconcile"` — the backend is IndexedDB or all configured local relays advertise NIP-77. The remote relay must also support NIP-77.

## Browser Compatibility

Requires a modern browser with IndexedDB, ES modules, and async/await support.

## Related Projects

- [nostr-bucket](https://github.com/hzrd149/nostr-bucket) — reference browser extension implementation
- [nostr-idb](https://github.com/hzrd149/nostr-idb) — IndexedDB backend for Nostr
- [applesauce-relay](https://github.com/hzrd149/applesauce) — relay pool used by the local-relay backend
