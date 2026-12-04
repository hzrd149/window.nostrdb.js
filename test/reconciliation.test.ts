import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { NostrIDB } from "nostr-idb";
import { RoutingBackend } from "../src/events/routing.js";
import { newerNote, note } from "./fixtures.js";

afterEach(() => mock.restore());

// Small NIP-77 responder: one IdList range through infinity, no event bodies.
function relayFixture(inventories: Record<string, string[]>) {
  const commands: string[] = [];
  const server = Bun.serve<{ peer: string }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      const peer = new URL(request.url).pathname;
      if (server.upgrade(request, { data: { peer } })) return;
      return Response.json({ supported_nips: [77] });
    },
    websocket: {
      message(ws, frame) {
        const [command, sub] = JSON.parse(frame.toString());
        commands.push(command);
        if (command !== "NEG-OPEN") return;
        const ids = inventories[ws.data.peer];
        if (!ids) {
          ws.send(JSON.stringify(["NEG-ERR", sub, "blocked: unavailable"]));
          return;
        }
        const payload =
          "61000002" + ids.length.toString(16).padStart(2, "0") + ids.join("");
        ws.send(JSON.stringify(["NEG-MSG", sub, payload]));
      },
    },
  });
  return {
    commands,
    url: (peer: string) => `ws://127.0.0.1:${server.port}/${peer}`,
    stop: () => server.stop(true),
  };
}

test("compares the local relay union with a remote relay using only NEG messages", async () => {
  const remoteOnly = "5".repeat(64);
  const relay = relayFixture({
    "/one": [note.id],
    "/two": [note.id, newerNote.id],
    "/remote": [note.id, remoteOnly],
  });
  try {
    const backend = new RoutingBackend({
      localRelays: [relay.url("one"), relay.url("two")],
    });
    expect(await backend.supports()).toEqual(["reconcile"]);
    await expect(backend.getSyncPairs({})).rejects.toThrow("timestamped");
    expect(await backend.reconcile(relay.url("remote"), {})).toEqual({
      have: [newerNote.id],
      need: [remoteOnly],
    });
    expect(relay.commands.filter((c) => c === "NEG-OPEN")).toHaveLength(3);
    expect(relay.commands.every((c) => c.startsWith("NEG-"))).toBe(true);
    backend.configure({
      localRelays: [relay.url("one"), relay.url("blocked")],
    });
    await expect(backend.reconcile(relay.url("remote"), {})).rejects.toThrow(
      "unavailable",
    );
  } finally {
    await relay.stop();
  }
});

test("compares IndexedDB pairs and sees a newly added ID on the next negotiation", async () => {
  spyOn(NostrIDB.prototype, "start").mockResolvedValue(undefined);
  const pairs = [{ id: note.id, created_at: note.created_at }];
  const inventory = spyOn(NostrIDB.prototype, "syncPairs").mockImplementation(
    async () => [...pairs],
  );
  spyOn(NostrIDB.prototype, "add").mockImplementation(
    async ({ id, created_at }) => {
      pairs.push({ id, created_at });
      return true;
    },
  );
  const query = spyOn(NostrIDB.prototype, "query");
  const relay = relayFixture({ "/remote": [note.id, newerNote.id] });
  try {
    const backend = new RoutingBackend({ localRelays: [] });
    const filter = { kinds: [1] };
    expect(await backend.reconcile(relay.url("remote"), filter)).toEqual({
      have: [],
      need: [newerNote.id],
    });
    await backend.add(newerNote);
    expect(await backend.reconcile(relay.url("remote"), filter)).toEqual({
      have: [],
      need: [],
    });
    expect(inventory).toHaveBeenCalledWith(filter);
    expect(query).not.toHaveBeenCalled();
  } finally {
    await relay.stop();
  }
});
