import type { NostrEvent } from "nostr-idb";

export const note: NostrEvent = {
  id: "1".repeat(64),
  pubkey: "2".repeat(64),
  sig: "3".repeat(128),
  kind: 1,
  created_at: 100,
  tags: [],
  content: "Hello Nostr",
};

export const newerNote: NostrEvent = {
  ...note,
  id: "4".repeat(64),
  created_at: 200,
};
