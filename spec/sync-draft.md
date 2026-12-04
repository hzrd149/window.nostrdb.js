# NIP-DB draft amendment: optional sync capabilities

**Status:** local proposal. [NIP-DB.md](NIP-DB.md) is a verbatim snapshot of
[`hzrd149/nostr-bucket:nip.md` at `dbd9d000dab08e4876faa7d47fa4282f4a97859d`](https://github.com/hzrd149/nostr-bucket/blob/dbd9d000dab08e4876faa7d47fa4282f4a97859d/nip.md).
Edit this amendment to propose changes. To refresh the baseline, replace the
snapshot from a specific upstream commit and update this permalink together.

## Proposed additions to the interface

```typescript
interface IWindowNostrDB {
  getSyncPairs?(
    filters: Filter | Filter[],
  ): Promise<{ id: string; created_at: number }[]>;
  reconcile?(
    remoteUrl: string,
    filter: Filter,
    signal?: AbortSignal,
  ): Promise<{ have: string[]; need: string[] }>;
}
```

Providers MAY implement either, both, or neither method. Applications MUST
check for the method and the corresponding token from `supports()` before use.
A token describes the current local backend; it does not guarantee that a
particular filter or remote relay will accept a request.

- **`"sync-pairs"`:** `getSyncPairs` returns the matching local inventory as
  event IDs and creation timestamps (Unix seconds), once per ID across all
  filters. The application can use its own relay connection and negentropy
  implementation. No event bodies are returned.
- **`"reconcile"`:** `reconcile` designates the provider as the network client:
  it connects to the application-specified remote relay and compares its
  filtered inventory with that of the selected local database using NIP-77.
  `have` lists local-only IDs; `need` lists remote-only IDs. Neither list
  implies an upload, download, or write. An empty pair of lists means the
  observed sets agree. If the provider cannot complete the comparison or the
  caller aborts it, it MUST reject rather than return partial differences.

These capabilities are independent: a relay-backed provider can reconcile
without having access to timestamped pairs. An implementation MUST NOT use an
unrelated database as a substitute inventory if the selected backend lacks a
capability. Providers may apply their usual network and permission policies.
