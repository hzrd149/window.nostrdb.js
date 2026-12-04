import { Relay, RelayPool } from "applesauce-relay";
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { EMPTY, Observable, of, Subject, throwError } from "rxjs";
import { LocalRelay } from "../src/events/local-relay.js";
import { newerNote, note } from "./fixtures.js";

const urls = ["ws://first.test/", "wss://second.test/", "ws://third.test/"];
const filter = { kinds: [1] };
const searchFilter = { ...filter, search: "nostr" };

afterEach(() => mock.restore());

test("publishes to every configured relay and succeeds if one accepts", async () => {
  const publish = spyOn(RelayPool.prototype, "publish")
    .mockResolvedValueOnce(
      urls.map((from, index) => ({ from, ok: index === 1 })),
    )
    .mockResolvedValueOnce(urls.map((from) => ({ from, ok: false })));
  const backend = new LocalRelay(urls);

  expect(await backend.add(note)).toBe(true);
  expect(await backend.add(note)).toBe(false);
  expect(publish.mock.calls).toEqual([
    [urls, note],
    [urls, note],
  ]);
});

test("looks up an exact event ID and returns undefined for no match or a request error", async () => {
  const request = spyOn(RelayPool.prototype, "request")
    .mockReturnValueOnce(of(newerNote, note))
    .mockReturnValueOnce(of(note))
    .mockReturnValueOnce(throwError(() => new Error("relay disconnected")));
  const backend = new LocalRelay(urls);

  expect(await backend.event(note.id)).toEqual(note);
  expect(await backend.event(newerNote.id)).toBeUndefined();
  expect(await backend.event(note.id)).toBeUndefined();
  expect(request).toHaveBeenCalledWith(
    urls,
    [{ ids: [note.id], limit: 1 }],
    expect.objectContaining({ timeout: expect.any(Number) }),
  );
});

test("returns the newest event that matches the requested address", async () => {
  const list = { ...note, kind: 30000, tags: [["d", "friends"]] };
  const newerList = { ...newerNote, kind: list.kind, tags: list.tags };
  const wrongAddress = { ...newerList, created_at: 300, tags: [["d", "work"]] };
  const wrongAuthor = { ...newerList, created_at: 400, pubkey: "5".repeat(64) };
  const request = spyOn(RelayPool.prototype, "request").mockReturnValue(
    of(list, wrongAddress, newerList, wrongAuthor),
  );
  const backend = new LocalRelay(urls);

  expect(await backend.replaceable(30000, note.pubkey, "friends")).toEqual(
    newerList,
  );
  expect(request).toHaveBeenCalledWith(
    urls,
    [{ kinds: [30000], authors: [note.pubkey], "#d": ["friends"], limit: 1 }],
    expect.objectContaining({ timeout: expect.any(Number) }),
  );
});

test("breaks replaceable event timestamp ties by lowest ID", async () => {
  const profile = { ...note, kind: 0 };
  const sameTime = { ...profile, id: newerNote.id };
  spyOn(RelayPool.prototype, "request").mockReturnValue(of(sameTime, profile));

  expect(await new LocalRelay(urls).replaceable(0, note.pubkey)).toEqual(
    profile,
  );
});

test("keeps replaceable lookups pending for later relay results and shares duplicates", async () => {
  const events = new Subject<typeof note>();
  const started = Promise.withResolvers<void>();
  const profile = { ...note, kind: 0 };
  const newest = { ...newerNote, kind: 0 };
  const request = spyOn(RelayPool.prototype, "request").mockImplementation(
    () => {
      started.resolve();
      return events;
    },
  );
  const backend = new LocalRelay(urls);
  const lookup = backend.replaceable(0, note.pubkey);
  const settled = mock();
  void lookup.then(settled);
  await started.promise;

  events.next(profile);
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  expect(backend.replaceable(0, note.pubkey)).toBe(lookup);

  events.next(newest);
  events.complete();
  expect(await lookup).toEqual(newest);
  expect(request).toHaveBeenCalledTimes(1);
});

test("returns undefined for missing replaceable events and skips invalid addresses", async () => {
  const request = spyOn(RelayPool.prototype, "request").mockReturnValue(EMPTY);
  const backend = new LocalRelay(urls);

  expect(await backend.replaceable(0, note.pubkey)).toBeUndefined();
  expect(await backend.replaceable(1, note.pubkey)).toBeUndefined();
  expect(await backend.replaceable(30000, note.pubkey)).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(1);
});

test("returns exact hits before the batch ends and shares in-flight duplicates", async () => {
  const events = new Subject<typeof note>();
  const started = Promise.withResolvers<void>();
  const request = spyOn(RelayPool.prototype, "request")
    .mockImplementationOnce(() => {
      started.resolve();
      return events;
    })
    .mockReturnValue(of(note));
  const backend = new LocalRelay(urls);

  const hit = backend.event(note.id);
  const missing = backend.event(newerNote.id);
  await started.promise;
  expect(backend.event(note.id)).toBe(hit);

  events.next(note);
  expect(await hit).toEqual(note);
  expect(backend.event(note.id)).toBe(hit);
  expect(request).toHaveBeenCalledTimes(1);

  events.error(new Error("relay disconnected"));
  expect(await missing).toBeUndefined();
  expect(await backend.event(note.id)).toEqual(note);
  expect(request).toHaveBeenCalledTimes(2);
});

test("releases a slot for queued batches when a request fails", async () => {
  const stalled = new Subject<typeof note>();
  const request = spyOn(RelayPool.prototype, "request")
    .mockReturnValueOnce(stalled)
    .mockReturnValueOnce(stalled)
    .mockReturnValueOnce(stalled)
    .mockReturnValueOnce(stalled)
    .mockReturnValueOnce(EMPTY);
  const backend = new LocalRelay(urls);
  const lookups = Array.from({ length: 64 * 5 }, (_, index) =>
    backend.event(index.toString(16).padStart(64, "0")),
  );
  expect(request).toHaveBeenCalledTimes(4);
  stalled.error(new Error("relay disconnected"));

  expect(
    (await Promise.all(lookups)).every((result) => result === undefined),
  ).toBe(true);
  expect(request).toHaveBeenCalledTimes(5);
});

test("tries the next relay when COUNT errors or completes without a result", async () => {
  const relay = spyOn(RelayPool.prototype, "relay");
  const count = spyOn(Relay.prototype, "count")
    .mockReturnValueOnce(throwError(() => new Error("COUNT failed")))
    .mockReturnValueOnce(EMPTY)
    .mockReturnValueOnce(of({ count: 12 }));
  const backend = new LocalRelay(urls);

  expect(await backend.count(filter)).toBe(12);
  expect(relay.mock.calls).toEqual(urls.map((url) => [url]));
  expect(count.mock.calls).toEqual(urls.map(() => [[filter]]));
});

test("treats zero as a valid COUNT result and stops asking relays", async () => {
  const count = spyOn(Relay.prototype, "count").mockReturnValue(
    of({ count: 0 }),
  );

  expect(await new LocalRelay(urls).count([filter])).toBe(0);
  expect(count).toHaveBeenCalledTimes(1);
});

test("returns zero if no relay answers COUNT", async () => {
  spyOn(Relay.prototype, "count").mockReturnValue(EMPTY);

  expect(await new LocalRelay(urls).count(filter)).toBe(0);
});

test("queries all relays without a search filter and sorts events newest first", async () => {
  const info = spyOn(Relay.prototype, "getInformation").mockResolvedValue(null);
  const request = spyOn(RelayPool.prototype, "request")
    .mockReturnValueOnce(of(note, newerNote))
    .mockReturnValueOnce(throwError(() => new Error("No relays responded")));
  const backend = new LocalRelay(urls);

  expect(await backend.query(filter)).toEqual([newerNote, note]);
  expect(await backend.query(filter)).toEqual([]);
  expect(request).toHaveBeenCalledWith(urls, [filter], {
    complete: expect.any(Function),
  });
  expect(info).not.toHaveBeenCalled();
});

test("uses only NIP-50 relays for searches and caches their advertised capabilities", async () => {
  const metadata = {
    name: "Unit test relay",
    description: "",
    pubkey: note.pubkey,
    contact: "",
    software: "",
    version: "",
  };
  const info = spyOn(Relay.prototype, "getInformation")
    .mockResolvedValueOnce({ ...metadata, supported_nips: [1] })
    .mockResolvedValueOnce({ ...metadata, supported_nips: [1, 50] })
    .mockResolvedValueOnce({ ...metadata, supported_nips: [] });
  const request = spyOn(RelayPool.prototype, "request").mockReturnValue(
    of(note),
  );
  const subscription = spyOn(
    RelayPool.prototype,
    "subscription",
  ).mockReturnValue(of(note));
  const backend = new LocalRelay(urls);
  const filters = [filter, searchFilter];

  expect(await backend.query(filters)).toEqual([note]);
  expect(await Array.fromAsync(backend.subscribe(filters))).toEqual([note]);
  expect(await backend.supports()).toEqual(["search"]);
  expect(request).toHaveBeenCalledWith([urls[1]], filters, {
    complete: expect.any(Function),
  });
  expect(subscription).toHaveBeenCalledWith([urls[1]], filters);
  expect(info).toHaveBeenCalledTimes(urls.length);
});

test("skips searches when no relay advertises NIP-50, even if discovery fails", async () => {
  spyOn(Relay.prototype, "getInformation").mockRejectedValue(
    new Error("no relay information"),
  );
  const request = spyOn(RelayPool.prototype, "request").mockReturnValue(EMPTY);
  const subscription = spyOn(
    RelayPool.prototype,
    "subscription",
  ).mockReturnValue(EMPTY);
  const backend = new LocalRelay(urls);

  expect(await backend.query(searchFilter)).toEqual([]);
  expect(await backend.subscribe(searchFilter).next()).toEqual({
    value: undefined,
    done: true,
  });
  expect(await backend.supports()).toEqual([]);
  expect(request).not.toHaveBeenCalled();
  expect(subscription).not.toHaveBeenCalled();
});

test("drains buffered events in arrival order after the relay stream completes", async () => {
  spyOn(RelayPool.prototype, "subscription").mockReturnValue(
    of(note, newerNote),
  );

  expect(await Array.fromAsync(new LocalRelay(urls).subscribe(filter))).toEqual(
    [note, newerNote],
  );
});

test("wakes a waiting consumer when an event arrives or the relay stream fails", async () => {
  const events = new Subject<typeof note>();
  spyOn(RelayPool.prototype, "subscription").mockReturnValue(events);
  const stream = new LocalRelay(urls).subscribe(filter);

  const first = stream.next();
  events.next(note);
  expect(await first).toEqual({ value: note, done: false });

  const end = stream.next();
  events.error(new Error("relay disconnected"));
  expect(await end).toEqual({ value: undefined, done: true });
});

test("unsubscribes from the relay when the consumer stops early", async () => {
  const close = mock();
  const subscription = spyOn(
    RelayPool.prototype,
    "subscription",
  ).mockReturnValue(
    new Observable((subscriber) => {
      subscriber.next(note);
      return close;
    }),
  );

  for await (const event of new LocalRelay(urls).subscribe(filter)) {
    expect(event).toEqual(note);
    break;
  }

  expect(subscription).toHaveBeenCalledWith(urls, [filter]);
  expect(close).toHaveBeenCalledTimes(1);
});
