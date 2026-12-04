import { expect, test } from "bun:test";
import type { Filter, NostrEvent } from "nostr-idb";
import { RoutingBackend } from "../src/events/routing.js";
import { note } from "./fixtures.js";

test("batches a cold burst of 1,000 IDs and limits outstanding WebSocket REQs", async () => {
  const notes = Array.from({ length: 1_000 }, (_, index) => ({
    ...note,
    id: (index + 1).toString(16).padStart(64, "0"),
  }));
  const lists = Array.from({ length: 20 }, (_, index) => ({
    ...note,
    id: (index + 10_001).toString(16).padStart(64, "0"),
    kind: 30_000,
    tags: [["d", `list:${index}`]],
  }));
  const eventsById = new Map(notes.map((event) => [event.id, event]));
  const listsByD = new Map(lists.map((event) => [event.tags[0]![1]!, event]));
  const missingId = "0".repeat(64);
  const requested: Filter[][] = [];
  let active = 0;
  let peak = 0;

  const relay = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (server.upgrade(request, { data: new Set<string>() })) return;
      return Response.json({ supported_nips: [1] });
    },
    websocket: {
      message(socket, data) {
        const [verb, id, ...filters] = JSON.parse(data.toString()) as [
          string,
          string,
          ...Filter[],
        ];
        if (verb === "CLOSE") {
          if (socket.data.delete(id)) active--;
          return;
        }
        if (verb !== "REQ") return;

        requested.push(filters);
        socket.data.add(id);
        peak = Math.max(peak, ++active);
        // Hold requests briefly so the client measures overlapping requests.
        setTimeout(() => {
          if (!socket.data.has(id)) return;
          for (const filter of filters) {
            const matches = filter.ids
              ? filter.ids.map((key) => eventsById.get(key))
              : (filter["#d"] ?? []).map((key) => listsByD.get(key));
            for (const event of matches.slice(0, filter.limit)) {
              if (event) socket.send(JSON.stringify(["EVENT", id, event]));
            }
          }
          socket.send(JSON.stringify(["EOSE", id]));
        }, 15);
      },
      close(socket) {
        active -= socket.data.size;
        socket.data.clear();
      },
    },
  });

  try {
    const url = relay.url.toString().replace("http:", "ws:");
    const backend = new RoutingBackend({ localRelays: [url] });
    const reads: Promise<NostrEvent | undefined>[] = [
      ...notes.map((event) => backend.event(event.id)),
      ...lists.map((event) =>
        backend.replaceable(event.kind, event.pubkey, event.tags[0]![1]),
      ),
      backend.event(missingId),
      backend.event(notes[0]!.id),
    ];
    const results = await Promise.all(reads);
    expect(results.map((event) => event?.id)).toEqual([
      ...notes.map((event) => event.id),
      ...lists.map((event) => event.id),
      undefined,
      notes[0]!.id,
    ]);

    const ids = requested.flatMap((filters) =>
      filters.flatMap((filter) => filter.ids ?? []),
    );
    expect(ids).toHaveLength(1_001);
    expect(new Set(ids).size).toBe(ids.length);
    expect(requested.filter(([filter]) => filter?.ids)).toHaveLength(16);
    expect(requested.filter(([filter]) => filter?.["#d"])).toHaveLength(2);
    expect(requested.every((filters) => filters.length <= 16)).toBe(true);
    expect(
      requested.every(([filter]) => (filter?.ids?.length ?? 0) <= 64),
    ).toBe(true);
    expect(peak).toBe(4);
  } finally {
    relay.stop(true);
  }
});
