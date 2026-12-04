import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { RoutingBackend } from "../src/events/routing.js";

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

function setWindow(value: Partial<Window> | undefined) {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    writable: true,
    value,
  });
}

async function importEntry(scenario: string) {
  // The entry point runs once per module instance.
  await import(`../src/index.ts?${scenario}`);
}

beforeEach(() => {
  spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  if (originalWindow) {
    Object.defineProperty(globalThis, "window", originalWindow);
  } else {
    Reflect.deleteProperty(globalThis, "window");
  }
  mock.restore();
});

test("can be imported without a browser window", async () => {
  setWindow(undefined);

  await importEntry("no-window");

  expect(globalThis.window).toBeUndefined();
});

test("installs the polyfill with no local relays by default", async () => {
  setWindow({});

  await importEntry("defaults");

  expect(window.nostrdb).toBeInstanceOf(RoutingBackend);
  expect(window.nostrdbConfig).toEqual({ localRelays: [] });
});

test("keeps the supplied configuration and makes no network requests at import", async () => {
  const config = { localRelays: ["ws://local.test/"] };
  setWindow({ nostrdbConfig: config });
  const fetchMock = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(null, { status: 200 }),
  );

  try {
    await importEntry("configured");

    expect(window.nostrdbConfig).toEqual(config);
    expect(window.nostrdb).toBeInstanceOf(RoutingBackend);
    expect(fetchMock).not.toHaveBeenCalled();
  } finally {
    fetchMock.mockRestore();
  }
});

test("preserves an existing window.nostrdb", async () => {
  const { add, event, replaceable, count, query, subscribe } =
    RoutingBackend.prototype;
  const existing = {
    add,
    event,
    replaceable,
    count,
    query,
    subscribe,
    supports: async () => [],
  };
  setWindow({ nostrdb: existing });

  await importEntry("existing");

  expect(window.nostrdb).toBe(existing);
  expect(window.nostrdb.reconcile).toBeUndefined();
  expect(window.nostrdb.getSyncPairs).toBeUndefined();
});
