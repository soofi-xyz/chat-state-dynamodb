import { describe, expect, it } from "vitest";
import {
  buildCacheKey,
  buildListEntryKey,
  buildLockKey,
  buildQueueEntryKey,
  buildSubscriptionKey,
  hashLogicalKey,
  padSequence,
} from "../src/keys";

describe("key helpers", () => {
  it("hashes logical keys with sha256 hex", () => {
    expect(hashLogicalKey("hello")).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
    );
  });

  it("pads sequences lexicographically", () => {
    expect(padSequence(42)).toBe("00000000000000000042");
  });

  it("builds thread-scoped keys", () => {
    expect(buildSubscriptionKey("pref", "thread-1")).toEqual({
      pk: "KP#pref#THREAD#thread-1",
      sk: "SUBSCRIPTION",
    });
    expect(buildLockKey("pref", "thread-1")).toEqual({
      pk: "KP#pref#THREAD#thread-1",
      sk: "LOCK",
    });
    expect(buildQueueEntryKey("pref", "thread-1", 7)).toEqual({
      pk: "KP#pref#THREAD#thread-1",
      sk: "QUEUE#ENTRY#00000000000000000007",
    });
  });

  it("builds hashed cache and list keys", () => {
    const cacheKey = buildCacheKey("pref", "state:user:1");
    const listKey = buildListEntryKey("pref", "state:user:1", 3, 11);

    expect(cacheKey.pk).toMatch(/^KP#pref#CACHE#[a-f0-9]{64}$/);
    expect(listKey.pk).toMatch(/^KP#pref#LIST#[a-f0-9]{64}$/);
    expect(listKey.sk).toBe(
      "ENTRY#00000000000000000003#00000000000000000011"
    );
  });
});
