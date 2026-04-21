import { createHash } from "node:crypto";

const SEQUENCE_WIDTH = 20;

export interface ItemKey {
  pk: string;
  sk: string;
}

export function hashLogicalKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export function padSequence(value: number): string {
  return value.toString().padStart(SEQUENCE_WIDTH, "0");
}

export function buildThreadPartitionKey(
  keyPrefix: string,
  threadId: string
): string {
  return `KP#${keyPrefix}#THREAD#${threadId}`;
}

export function buildCachePartitionKey(
  keyPrefix: string,
  logicalKey: string
): string {
  return `KP#${keyPrefix}#CACHE#${hashLogicalKey(logicalKey)}`;
}

export function buildListPartitionKey(
  keyPrefix: string,
  logicalKey: string
): string {
  return `KP#${keyPrefix}#LIST#${hashLogicalKey(logicalKey)}`;
}

export function buildSubscriptionKey(
  keyPrefix: string,
  threadId: string
): ItemKey {
  return {
    pk: buildThreadPartitionKey(keyPrefix, threadId),
    sk: "SUBSCRIPTION",
  };
}

export function buildLockKey(keyPrefix: string, threadId: string): ItemKey {
  return {
    pk: buildThreadPartitionKey(keyPrefix, threadId),
    sk: "LOCK",
  };
}

export function buildQueueMetaKey(
  keyPrefix: string,
  threadId: string
): ItemKey {
  return {
    pk: buildThreadPartitionKey(keyPrefix, threadId),
    sk: "QUEUE#META",
  };
}

export function buildQueueEntryKey(
  keyPrefix: string,
  threadId: string,
  sequence: number
): ItemKey {
  return {
    pk: buildThreadPartitionKey(keyPrefix, threadId),
    sk: `QUEUE#ENTRY#${padSequence(sequence)}`,
  };
}

export function buildCacheKey(keyPrefix: string, logicalKey: string): ItemKey {
  return {
    pk: buildCachePartitionKey(keyPrefix, logicalKey),
    sk: "VALUE",
  };
}

export function buildListMetaKey(
  keyPrefix: string,
  logicalKey: string
): ItemKey {
  return {
    pk: buildListPartitionKey(keyPrefix, logicalKey),
    sk: "META",
  };
}

export function buildListEntryKey(
  keyPrefix: string,
  logicalKey: string,
  generation: number,
  sequence: number
): ItemKey {
  return {
    pk: buildListPartitionKey(keyPrefix, logicalKey),
    sk: `ENTRY#${padSequence(generation)}#${padSequence(sequence)}`,
  };
}
