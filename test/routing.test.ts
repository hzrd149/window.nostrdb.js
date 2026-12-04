import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { NostrIDB } from "nostr-idb";
import { LocalRelay } from "../src/events/local-relay.js";
import { NostrIDBWrapper } from "../src/events/nostr-idb.js";
import { RoutingBackend } from "../src/events/routing.js";
import { note, newerNote } from "./fixtures.js";

const relayUrl = "ws://local.test/";
const otherRelayUrl = "wss://other.test/";
const filter = { kinds: [1] };

beforeEach(() => {
  spyOn(NostrIDB.prototype, "start").mockResolvedValue(undefined);
});

afterEach(() => mock.restore());

test("uses IndexedDB without probing when no relays are configured", async () => {
  const fetchMock = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(null, { status: 200 }),
  );
  const query = spyOn(NostrIDBWrapper.prototype, "query").mockResolvedValue([
    note,
  ]);
  const event = spyOn(NostrIDBWrapper.prototype, "event").mockResolvedValue(
    note,
  );
  const replaceable = spyOn(
    NostrIDBWrapper.prototype,
    "replaceable",
  ).mockResolvedValue(undefined);
  spyOn(NostrIDBWrapper.prototype, "supports").mockResolvedValue(["search"]);
  const backend = new RoutingBackend({ localRelays: [] });

  expect(await backend.query(filter)).toEqual([note]);
  expect(await backend.event(note.id)).toEqual(note);
  expect(
    await backend.replaceable(30000, note.pubkey, "friends"),
  ).toBeUndefined();
  expect(await backend.supports()).toEqual(["search"]);
  expect(query).toHaveBeenCalledWith(filter);
  expect(event).toHaveBeenCalledWith(note.id);
  expect(replaceable).toHaveBeenCalledWith(30000, note.pubkey, "friends");
  expect(fetchMock).not.toHaveBeenCalled();
});

test("probes lazily and shares a probe across concurrent requests", async () => {
  const response = Promise.withResolvers<Response>();
  const fetchMock = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockReturnValueOnce(response.promise);
  const query = spyOn(LocalRelay.prototype, "query").mockResolvedValue([note]);
  const add = spyOn(LocalRelay.prototype, "add").mockResolvedValue(true);
  const backend = new RoutingBackend({
    localRelays: [relayUrl, otherRelayUrl],
  });

  expect(fetchMock).not.toHaveBeenCalled();
  const results = Promise.all([backend.query(filter), backend.add(note)]);
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    "http://local.test/",
    "https://other.test/",
  ]);
  for (const [, options] of fetchMock.mock.calls) {
    expect(new Headers(options?.headers).get("Accept")).toBe(
      "application/nostr+json",
    );
  }
  response.resolve(new Response(null, { status: 200 }));

  expect(await results).toEqual([[note], true]);
  expect(query).toHaveBeenCalledWith(filter);
  expect(add).toHaveBeenCalledWith(note);
  expect(await backend.query(filter)).toEqual([note]);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test("caches an unreachable relay and retries when the cache expires", async () => {
  const clock = spyOn(Date, "now").mockReturnValue(1_000);
  const fetchMock = spyOn(globalThis, "fetch")
    .mockRejectedValueOnce(new Error("relay unreachable"))
    .mockResolvedValueOnce(new Response(null, { status: 200 }));
  spyOn(NostrIDBWrapper.prototype, "count").mockResolvedValue(3);
  spyOn(LocalRelay.prototype, "count").mockResolvedValue(7);
  const backend = new RoutingBackend({ localRelays: [relayUrl] });

  expect(await backend.count(filter)).toBe(3);
  clock.mockReturnValue(60_999);
  expect(await backend.count(filter)).toBe(3);
  expect(fetchMock).toHaveBeenCalledTimes(1);

  clock.mockReturnValue(61_000);
  expect(await backend.count(filter)).toBe(7);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test("ignores an outdated probe result after the relay configuration changes", async () => {
  const oldResponse = Promise.withResolvers<Response>();
  const fetchMock = spyOn(globalThis, "fetch")
    .mockReturnValueOnce(oldResponse.promise)
    .mockResolvedValueOnce(new Response(null, { status: 200 }));
  spyOn(LocalRelay.prototype, "query").mockResolvedValue([note]);
  spyOn(NostrIDBWrapper.prototype, "query").mockResolvedValue([]);
  const backend = new RoutingBackend({ localRelays: [relayUrl] });

  const oldQuery = backend.query(filter);
  backend.configure({ localRelays: [otherRelayUrl] });
  expect(await backend.query(filter)).toEqual([note]);
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    "http://local.test/",
    "https://other.test/",
  ]);

  oldResponse.resolve(new Response(null, { status: 503 }));
  await oldQuery;
  expect(await backend.query(filter)).toEqual([note]);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test("keeps an active subscription on its original backend after reconfiguration", async () => {
  const fetchMock = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(null, { status: 200 }),
  );
  const close = mock();
  const subscribe = spyOn(LocalRelay.prototype, "subscribe").mockImplementation(
    async function* () {
      try {
        yield note;
        yield newerNote;
      } finally {
        close();
      }
    },
  );
  spyOn(NostrIDBWrapper.prototype, "query").mockResolvedValue([]);
  const backend = new RoutingBackend({ localRelays: [relayUrl] });
  const stream = backend.subscribe(filter);

  expect(fetchMock).not.toHaveBeenCalled();
  try {
    expect(await stream.next()).toEqual({ value: note, done: false });
    expect(subscribe).toHaveBeenCalledWith(filter);
    backend.configure({ localRelays: [] });
    expect(await backend.query(filter)).toEqual([]);
    expect(await stream.next()).toEqual({ value: newerNote, done: false });
  } finally {
    await stream.return(undefined);
  }
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
});
