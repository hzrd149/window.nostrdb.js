import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { NostrIDB } from "nostr-idb";
import { NostrIDBWrapper } from "../src/events/nostr-idb.js";
import { note } from "./fixtures.js";

const filter = { kinds: [1] };

beforeEach(() => {
  // The real dependency opens IndexedDB from its constructor.
  spyOn(NostrIDB.prototype, "start").mockResolvedValue(undefined);
});

afterEach(() => mock.restore());

test("forwards event writes and lookups to nostr-idb", async () => {
  const add = spyOn(NostrIDB.prototype, "add").mockResolvedValue(false);
  const event = spyOn(NostrIDB.prototype, "event").mockResolvedValue(note);
  const replaceable = spyOn(
    NostrIDB.prototype,
    "replaceable",
  ).mockResolvedValue(undefined);
  const backend = new NostrIDBWrapper();

  expect(await backend.add(note)).toBe(false);
  expect(await backend.event(note.id)).toEqual(note);
  expect(
    await backend.replaceable(30000, note.pubkey, "friends"),
  ).toBeUndefined();
  expect(add).toHaveBeenCalledWith(note);
  expect(event).toHaveBeenCalledWith(note.id);
  expect(replaceable).toHaveBeenCalledWith(30000, note.pubkey, "friends");
});

test("passes filters through to count, query, and subscribe", async () => {
  const count = spyOn(NostrIDB.prototype, "count").mockResolvedValue(1);
  const query = spyOn(NostrIDB.prototype, "query").mockResolvedValue([note]);
  const subscribe = spyOn(NostrIDB.prototype, "subscribe").mockImplementation(
    async function* () {
      yield note;
    },
  );
  const backend = new NostrIDBWrapper();
  const filters = [filter];

  expect(await backend.count(filter)).toBe(1);
  expect(await backend.query(filters)).toEqual([note]);
  expect(await Array.fromAsync(backend.subscribe(filters))).toEqual([note]);
  expect(count).toHaveBeenCalledWith(filter);
  expect(query).toHaveBeenCalledWith(filters);
  expect(subscribe).toHaveBeenCalledWith(filters);
});

test("exposes sync capabilities alongside recognized upstream features", async () => {
  const supports = spyOn(NostrIDB.prototype, "supports")
    .mockResolvedValueOnce(["search", "other"])
    .mockResolvedValueOnce(["other"]);
  const backend = new NostrIDBWrapper();

  expect(await backend.supports()).toEqual([
    "search",
    "sync-pairs",
    "reconcile",
  ]);
  expect(await backend.supports()).toEqual(["sync-pairs", "reconcile"]);
  expect(supports).toHaveBeenCalledTimes(2);
});
