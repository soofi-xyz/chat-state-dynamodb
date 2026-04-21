import type { DescribeTableCommandOutput } from "@aws-sdk/client-dynamodb";
import type {
  BatchWriteCommandInput,
  DeleteCommandInput,
  GetCommandInput,
  PutCommandInput,
  QueryCommandInput,
  TransactWriteCommandInput,
} from "@aws-sdk/lib-dynamodb";
import type { Logger, QueueEntry } from "chat";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildCacheKey } from "../src/keys";

const mockDescribeSend = vi.fn<
  (command: { input: { TableName: string } }) => Promise<DescribeTableCommandOutput>
>();
const mockDocumentSend = vi.fn<
  (command: { input: Record<string, unknown> }) => Promise<Record<string, unknown>>
>();

vi.mock("@aws-sdk/client-dynamodb", () => {
  class MockDynamoDBClient {
    send = mockDescribeSend;
  }

  class MockDescribeTableCommand {
    constructor(public readonly input: { TableName: string }) {}
  }

  return {
    DescribeTableCommand: MockDescribeTableCommand,
    DynamoDBClient: MockDynamoDBClient,
  };
});

vi.mock("@aws-sdk/lib-dynamodb", () => {
  class MockCommand {
    readonly kind: string;

    constructor(
      kind: string,
      public readonly input: Record<string, unknown>
    ) {
      this.kind = kind;
    }
  }

  return {
    BatchWriteCommand: class extends MockCommand {
      constructor(input: Record<string, unknown>) {
        super("batch-write", input);
      }
    },
    DeleteCommand: class extends MockCommand {
      constructor(input: Record<string, unknown>) {
        super("delete", input);
      }
    },
    DynamoDBDocumentClient: {
      from: () => ({
        send: mockDocumentSend,
      }),
    },
    GetCommand: class extends MockCommand {
      constructor(input: Record<string, unknown>) {
        super("get", input);
      }
    },
    PutCommand: class extends MockCommand {
      constructor(input: Record<string, unknown>) {
        super("put", input);
      }
    },
    QueryCommand: class extends MockCommand {
      constructor(input: Record<string, unknown>) {
        super("query", input);
      }
    },
    TransactWriteCommand: class extends MockCommand {
      constructor(input: Record<string, unknown>) {
        super("transact-write", input);
      }
    },
  };
});

const { DynamoDbStateAdapter, createDynamoDbState } = await import("../src/index");

type TableItem = Record<string, unknown>;

class FakeDynamoDbTable {
  private readonly items = new Map<string, TableItem>();

  async send(command: {
    input: Record<string, unknown>;
    kind: string;
  }): Promise<Record<string, unknown>> {
    switch (command.kind) {
      case "put":
        return this.handlePut(command.input as PutCommandInput);
      case "get":
        return this.handleGet(command.input as GetCommandInput);
      case "delete":
        return this.handleDelete(command.input as DeleteCommandInput);
      case "query":
        return this.handleQuery(command.input as QueryCommandInput);
      case "batch-write":
        return this.handleBatchWrite(command.input as BatchWriteCommandInput);
      case "transact-write":
        return this.handleTransactWrite(command.input as TransactWriteCommandInput);
      default:
        throw new Error(`Unsupported command input: ${JSON.stringify(command.input)}`);
    }
  }

  getItem(pk: string, sk: string): TableItem | undefined {
    return this.items.get(`${pk}|${sk}`);
  }

  private handlePut(input: PutCommandInput): Record<string, unknown> {
    const item = structuredClone(input.Item as TableItem);
    const key = keyOf(item.pk as string, item.sk as string);
    const existing = this.items.get(key);

    if (
      input.ConditionExpression &&
      !evaluateCondition(
        input.ConditionExpression,
        existing,
        input.ExpressionAttributeValues as Record<string, unknown> | undefined
      )
    ) {
      throw conditionalError("ConditionalCheckFailedException");
    }

    this.items.set(key, item);
    return {};
  }

  private handleGet(input: GetCommandInput): Record<string, unknown> {
    const key = input.Key as { pk: string; sk: string };
    const item = this.items.get(keyOf(key.pk, key.sk));
    return { Item: item ? structuredClone(item) : undefined };
  }

  private handleDelete(input: DeleteCommandInput): Record<string, unknown> {
    const key = input.Key as { pk: string; sk: string };
    const currentKey = keyOf(key.pk, key.sk);
    const existing = this.items.get(currentKey);

    if (
      input.ConditionExpression &&
      !evaluateCondition(
        input.ConditionExpression,
        existing,
        input.ExpressionAttributeValues as Record<string, unknown> | undefined
      )
    ) {
      throw conditionalError("ConditionalCheckFailedException");
    }

    this.items.delete(currentKey);
    return {};
  }

  private handleQuery(input: QueryCommandInput): Record<string, unknown> {
    const values = input.ExpressionAttributeValues as Record<string, string>;
    const pk = values[":pk"];
    const startSk = values[":startSk"];
    const endSk = values[":endSk"];
    const keys = [...this.items.keys()].filter((entryKey) => entryKey.startsWith(`${pk}|`));
    const items = keys
      .map((entryKey) => this.items.get(entryKey) as TableItem)
      .filter((item) => {
        const sk = item.sk as string;
        return sk >= startSk && sk <= endSk;
      })
      .sort((left, right) => ((left.sk as string) < (right.sk as string) ? -1 : 1))
      .map((item) => {
        if (input.ProjectionExpression === "pk, sk") {
          return {
            pk: item.pk,
            sk: item.sk,
          };
        }

        return structuredClone(item);
      });

    return { Items: items };
  }

  private handleBatchWrite(input: BatchWriteCommandInput): Record<string, unknown> {
    for (const requestItems of Object.values(input.RequestItems ?? {})) {
      for (const request of requestItems ?? []) {
        const key = request.DeleteRequest?.Key as { pk: string; sk: string };
        if (key) {
          this.items.delete(keyOf(key.pk, key.sk));
        }
      }
    }

    return { UnprocessedItems: {} };
  }

  private handleTransactWrite(
    input: TransactWriteCommandInput
  ): Record<string, unknown> {
    const snapshot = new Map<string, TableItem>(
      [...this.items.entries()].map(([key, value]) => [key, structuredClone(value)])
    );

    try {
      for (const transactionItem of input.TransactItems ?? []) {
        if (transactionItem.Put) {
          this.handlePut(transactionItem.Put);
          continue;
        }

        if (transactionItem.Delete) {
          this.handleDelete(transactionItem.Delete);
          continue;
        }
      }
    } catch (error) {
      this.items.clear();
      for (const [key, value] of snapshot.entries()) {
        this.items.set(key, value);
      }

      throw transactionError();
    }

    return {};
  }
}

function keyOf(pk: string, sk: string): string {
  return `${pk}|${sk}`;
}

function conditionalError(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}

function transactionError(): Error & {
  CancellationReasons: Array<{ Code: string }>;
} {
  const error = new Error("transaction cancelled") as Error & {
    CancellationReasons: Array<{ Code: string }>;
  };
  error.name = "TransactionCanceledException";
  error.CancellationReasons = [{ Code: "ConditionalCheckFailed" }];
  return error;
}

function evaluateCondition(
  expression: string,
  existing: TableItem | undefined,
  values: Record<string, unknown> | undefined
): boolean {
  switch (expression) {
    case "attribute_not_exists(pk) AND attribute_not_exists(sk)":
      return existing === undefined;
    case "attribute_not_exists(pk) OR expiresAtMs <= :now":
      return (
        existing === undefined ||
        ((existing.expiresAtMs as number | undefined) ?? Number.NEGATIVE_INFINITY) <=
          (values?.[":now"] as number)
      );
    case "token = :token":
    case "#token = :token":
      return existing?.token === values?.[":token"];
    case "token = :token AND expiresAtMs > :now":
    case "#token = :token AND expiresAtMs > :now":
      return (
        existing?.token === values?.[":token"] &&
        typeof existing.expiresAtMs === "number" &&
        (existing.expiresAtMs as number) > (values?.[":now"] as number)
      );
    case "expiresAtMs = :expectedExpiresAtMs":
      return existing?.expiresAtMs === values?.[":expectedExpiresAtMs"];
    case "version = :expectedVersion":
      return existing?.version === values?.[":expectedVersion"];
    default:
      throw new Error(`Unsupported condition expression: ${expression}`);
  }
}

const mockLogger: Logger = {
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
};

describe("DynamoDbStateAdapter", () => {
  let adapter: DynamoDbStateAdapter;
  let fakeTable: FakeDynamoDbTable;

  beforeEach(async () => {
    vi.restoreAllMocks();
    fakeTable = new FakeDynamoDbTable();
    mockDescribeSend.mockResolvedValue({
      Table: {
        KeySchema: [
          { AttributeName: "pk", KeyType: "HASH" },
          { AttributeName: "sk", KeyType: "RANGE" },
        ],
      },
    });
    mockDocumentSend.mockImplementation((command) => fakeTable.send(command));

    adapter = createDynamoDbState({
      credentials: {
        accessKeyId: "test",
        secretAccessKey: "test",
      },
      logger: mockLogger,
      region: "us-east-1",
      tableName: "chat-state",
    });

    await adapter.connect();
  });

  it("creates an adapter instance", () => {
    expect(adapter).toBeInstanceOf(DynamoDbStateAdapter);
  });

  it("validates the table schema on connect", async () => {
    const invalidAdapter = createDynamoDbState({
      credentials: {
        accessKeyId: "test",
        secretAccessKey: "test",
      },
      region: "us-east-1",
      tableName: "bad-table",
    });

    mockDescribeSend.mockResolvedValueOnce({
      Table: {
        KeySchema: [{ AttributeName: "id", KeyType: "HASH" }],
      },
    });

    await expect(invalidAdapter.connect()).rejects.toThrow('"pk"');
  });

  it("throws for operations before connect", async () => {
    const disconnected = createDynamoDbState({
      credentials: {
        accessKeyId: "test",
        secretAccessKey: "test",
      },
      region: "us-east-1",
      tableName: "chat-state",
    });

    await expect(disconnected.get("x")).rejects.toThrow("not connected");
  });

  it("supports subscriptions", async () => {
    await adapter.subscribe("thread-1");
    expect(await adapter.isSubscribed("thread-1")).toBe(true);
    await adapter.unsubscribe("thread-1");
    expect(await adapter.isSubscribed("thread-1")).toBe(false);
  });

  it("acquires, extends, releases, and force-releases locks", async () => {
    const lock = await adapter.acquireLock("thread-1", 5_000);
    expect(lock?.threadId).toBe("thread-1");
    expect(await adapter.acquireLock("thread-1", 5_000)).toBeNull();
    expect(await adapter.extendLock(lock as NonNullable<typeof lock>, 5_000)).toBe(
      true
    );

    await adapter.releaseLock({
      expiresAt: Date.now() + 5_000,
      threadId: "thread-1",
      token: "wrong",
    });
    expect(await adapter.acquireLock("thread-1", 5_000)).toBeNull();

    await adapter.forceReleaseLock("thread-1");
    expect(await adapter.acquireLock("thread-1", 5_000)).not.toBeNull();
  });

  it("treats expired locks as replaceable", async () => {
    vi.useFakeTimers();

    try {
      const lock = await adapter.acquireLock("thread-2", 10);
      await vi.advanceTimersByTimeAsync(20);
      expect(
        await adapter.extendLock(lock as NonNullable<typeof lock>, 10)
      ).toBe(false);
      expect(await adapter.acquireLock("thread-2", 1_000)).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stores cache values with TTL and setIfNotExists semantics", async () => {
    vi.useFakeTimers();

    try {
      await adapter.set("cache-1", { ok: true }, 50);
      expect(await adapter.get<{ ok: boolean }>("cache-1")).toEqual({ ok: true });
      expect(await adapter.setIfNotExists("cache-1", { ok: false })).toBe(false);

      await vi.advanceTimersByTimeAsync(60);

      expect(await adapter.get("cache-1")).toBeNull();
      expect(await adapter.setIfNotExists("cache-1", { ok: "new" })).toBe(true);
      expect(await adapter.get("cache-1")).toEqual({ ok: "new" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not delete a refreshed cache value during expired-key cleanup", async () => {
    vi.useFakeTimers();

    try {
      await adapter.set("cache-race", { ok: "stale" }, 10);
      await vi.advanceTimersByTimeAsync(20);

      const originalSend = fakeTable.send.bind(fakeTable);
      const cacheKey = buildCacheKey("chat-sdk", "cache-race");
      let injectedRefresh = false;

      mockDocumentSend.mockImplementation(async (command) => {
        if (
          !injectedRefresh &&
          command.kind === "delete" &&
          (command.input.Key as { pk: string; sk: string }).pk === cacheKey.pk &&
          (command.input.Key as { pk: string; sk: string }).sk === cacheKey.sk
        ) {
          injectedRefresh = true;
          await adapter.set("cache-race", { ok: "fresh" });
        }

        return originalSend(command);
      });

      expect(await adapter.get("cache-race")).toBeNull();
      await Promise.resolve();
      await Promise.resolve();

      expect(await adapter.get("cache-race")).toEqual({ ok: "fresh" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("appends to lists, trims to max length, and refreshes TTL", async () => {
    vi.useFakeTimers();

    try {
      await adapter.appendToList("list-1", { id: 1 }, { maxLength: 2, ttlMs: 50 });
      await adapter.appendToList("list-1", { id: 2 }, { maxLength: 2, ttlMs: 50 });
      await vi.advanceTimersByTimeAsync(30);
      await adapter.appendToList("list-1", { id: 3 }, { maxLength: 2, ttlMs: 50 });

      expect(await adapter.getList("list-1")).toEqual([{ id: 2 }, { id: 3 }]);

      await vi.advanceTimersByTimeAsync(60);
      expect(await adapter.getList("list-1")).toEqual([]);

      await adapter.appendToList("list-1", { id: 4 });
      expect(await adapter.getList("list-1")).toEqual([{ id: 4 }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("enqueues, dequeues, compacts expired heads, and reports depth", async () => {
    vi.useFakeTimers();

    try {
      const firstEntry = createQueueEntry("one", 50);
      const secondEntry = createQueueEntry("two", 50);
      const thirdEntry = createQueueEntry("three", 200);

      expect(await adapter.enqueue("thread-queue", firstEntry, 2)).toBe(1);
      expect(await adapter.enqueue("thread-queue", secondEntry, 2)).toBe(2);
      expect(await adapter.enqueue("thread-queue", thirdEntry, 2)).toBe(2);

      expect(await adapter.dequeue("thread-queue")).toEqual(secondEntry);

      await vi.advanceTimersByTimeAsync(250);

      expect(await adapter.queueDepth("thread-queue")).toBe(0);
      expect(await adapter.dequeue("thread-queue")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries conditional conflicts in queue operations", async () => {
    const conflict = transactionError();
    const originalSend = fakeTable.send.bind(fakeTable);
    let shouldFail = true;

    mockDocumentSend.mockImplementation(async (command) => {
      if (shouldFail && "TransactItems" in command.input) {
        shouldFail = false;
        throw conflict;
      }

      return originalSend(command);
    });

    expect(await adapter.enqueue("thread-retry", createQueueEntry("retry", 100), 2)).toBe(
      1
    );
  });

  it("namespaces keys with the configured prefix", async () => {
    const prefixed = createDynamoDbState({
      credentials: {
        accessKeyId: "test",
        secretAccessKey: "test",
      },
      keyPrefix: "custom",
      logger: mockLogger,
      region: "us-east-1",
      tableName: "chat-state",
    });

    await prefixed.connect();
    await prefixed.subscribe("thread-pref");

    expect(
      fakeTable.getItem("KP#custom#THREAD#thread-pref", "SUBSCRIPTION")
    ).toBeDefined();
  });
});

function createQueueEntry(label: string, ttlMs: number): QueueEntry {
  const now = Date.now();
  return {
    enqueuedAt: now,
    expiresAt: now + ttlMs,
    message: {
      adapterName: "slack",
      author: {
        id: "user-1",
        isBot: false,
        name: "User",
      },
      channelId: "channel-1",
      id: label,
      mentions: [],
      raw: null,
      reactions: [],
      text: label,
      threadId: "thread-queue",
      timestamp: now,
    } as QueueEntry["message"],
  };
}
