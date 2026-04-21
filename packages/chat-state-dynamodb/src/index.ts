import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  BatchWriteCommand,
  TransactWriteCommand,
  type TransactWriteCommandInput,
} from "@aws-sdk/lib-dynamodb";
import {
  DescribeTableCommand,
  DynamoDBClient,
  type DynamoDBClientConfig,
} from "@aws-sdk/client-dynamodb";
import type { AwsCredentialIdentity, Provider } from "@aws-sdk/types";
import type { Lock, Logger, QueueEntry, StateAdapter } from "chat";
import { ConsoleLogger } from "chat";
import {
  buildCacheKey,
  buildListEntryKey,
  buildListMetaKey,
  buildLockKey,
  buildQueueEntryKey,
  buildQueueMetaKey,
  buildSubscriptionKey,
} from "./keys";

const DEFAULT_KEY_PREFIX = "chat-sdk";
const MAX_RETRY_ATTEMPTS = 5;

interface BaseItem {
  entityType: string;
  keyPrefix: string;
  pk: string;
  sk: string;
}

interface SubscriptionItem extends BaseItem {
  entityType: "subscription";
  threadId: string;
}

interface LockItem extends BaseItem {
  entityType: "lock";
  expiresAtMs: number;
  threadId: string;
  token: string;
  ttl: number;
}

interface CacheItem extends BaseItem {
  entityType: "cache";
  expiresAtMs?: number;
  logicalKey: string;
  payload: unknown;
  ttl?: number;
}

interface QueueMetaItem extends BaseItem {
  entityType: "queue-meta";
  headSeq: number;
  tailSeq: number;
  threadId: string;
  version: number;
}

interface QueueEntryItem extends BaseItem {
  entityType: "queue-entry";
  expiresAtMs: number;
  payload: QueueEntry;
  sequence: number;
  threadId: string;
  ttl: number;
}

interface ListMetaItem extends BaseItem {
  entityType: "list-meta";
  expiresAtMs?: number;
  generation: number;
  headSeq: number;
  logicalKey: string;
  tailSeq: number;
  version: number;
}

interface ListEntryItem extends BaseItem {
  entityType: "list-entry";
  generation: number;
  logicalKey: string;
  payload: unknown;
  sequence: number;
}

export interface DynamoDbStateAdapterOptions {
  credentials: AwsCredentialIdentity | Provider<AwsCredentialIdentity>;
  dynamoDbClientConfig?: Omit<
    DynamoDBClientConfig,
    "credentials" | "endpoint" | "region"
  >;
  endpoint?: string;
  keyPrefix?: string;
  logger?: Logger;
  region: string;
  tableName: string;
}

export class DynamoDbStateAdapter implements StateAdapter {
  private readonly documentClient: DynamoDBDocumentClient;
  private readonly keyPrefix: string;
  private readonly logger: Logger;
  private readonly rawClient: DynamoDBClient;
  private readonly tableName: string;
  private connected = false;
  private connectPromise: Promise<void> | null = null;

  constructor(private readonly options: DynamoDbStateAdapterOptions) {
    this.tableName = options.tableName;
    this.keyPrefix = options.keyPrefix ?? DEFAULT_KEY_PREFIX;
    this.logger =
      options.logger ?? new ConsoleLogger("info").child("dynamodb");

    this.rawClient = new DynamoDBClient({
      ...options.dynamoDbClientConfig,
      credentials: options.credentials,
      endpoint: options.endpoint,
      region: options.region,
    });

    this.documentClient = DynamoDBDocumentClient.from(this.rawClient, {
      marshallOptions: {
        removeUndefinedValues: true,
      },
    });
  }

  async connect(): Promise<void> {
    if (this.connected) {
      return;
    }

    if (!this.connectPromise) {
      this.connectPromise = this.validateTable()
        .then(() => {
          this.connected = true;
        })
        .catch((error) => {
          this.connectPromise = null;
          throw error;
        });
    }

    await this.connectPromise;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.connectPromise = null;
  }

  async subscribe(threadId: string): Promise<void> {
    this.ensureConnected();
    const key = buildSubscriptionKey(this.keyPrefix, threadId);
    const item: SubscriptionItem = {
      ...key,
      entityType: "subscription",
      keyPrefix: this.keyPrefix,
      threadId,
    };

    await this.documentClient.send(
      new PutCommand({
        Item: item,
        TableName: this.tableName,
      })
    );
  }

  async unsubscribe(threadId: string): Promise<void> {
    this.ensureConnected();
    await this.documentClient.send(
      new DeleteCommand({
        Key: buildSubscriptionKey(this.keyPrefix, threadId),
        TableName: this.tableName,
      })
    );
  }

  async isSubscribed(threadId: string): Promise<boolean> {
    this.ensureConnected();

    const result = await this.documentClient.send(
      new GetCommand({
        ConsistentRead: true,
        Key: buildSubscriptionKey(this.keyPrefix, threadId),
        TableName: this.tableName,
      })
    );

    return result.Item !== undefined;
  }

  async acquireLock(threadId: string, ttlMs: number): Promise<Lock | null> {
    this.ensureConnected();

    const now = Date.now();
    const token = `ddb_${randomUUID()}`;
    const expiresAtMs = now + ttlMs;
    const key = buildLockKey(this.keyPrefix, threadId);
    const item: LockItem = {
      ...key,
      entityType: "lock",
      expiresAtMs,
      keyPrefix: this.keyPrefix,
      threadId,
      token,
      ttl: toEpochSeconds(expiresAtMs),
    };

    try {
      await this.documentClient.send(
        new PutCommand({
          ConditionExpression:
            "attribute_not_exists(pk) OR expiresAtMs <= :now",
          ExpressionAttributeValues: {
            ":now": now,
          },
          Item: item,
          TableName: this.tableName,
        })
      );
    } catch (error) {
      if (isConditionalConflict(error)) {
        return null;
      }

      throw error;
    }

    return {
      expiresAt: expiresAtMs,
      threadId,
      token,
    };
  }

  async forceReleaseLock(threadId: string): Promise<void> {
    this.ensureConnected();

    await this.documentClient.send(
      new DeleteCommand({
        Key: buildLockKey(this.keyPrefix, threadId),
        TableName: this.tableName,
      })
    );
  }

  async releaseLock(lock: Lock): Promise<void> {
    this.ensureConnected();

    try {
      await this.documentClient.send(
        new DeleteCommand({
          ConditionExpression: "#token = :token",
          ExpressionAttributeNames: {
            "#token": "token",
          },
          ExpressionAttributeValues: {
            ":token": lock.token,
          },
          Key: buildLockKey(this.keyPrefix, lock.threadId),
          TableName: this.tableName,
        })
      );
    } catch (error) {
      if (!isConditionalConflict(error)) {
        throw error;
      }
    }
  }

  async extendLock(lock: Lock, ttlMs: number): Promise<boolean> {
    this.ensureConnected();

    const now = Date.now();
    const expiresAtMs = now + ttlMs;

    try {
      await this.documentClient.send(
        new PutCommand({
          ConditionExpression: "#token = :token AND expiresAtMs > :now",
          ExpressionAttributeNames: {
            "#token": "token",
          },
          ExpressionAttributeValues: {
            ":now": now,
            ":token": lock.token,
          },
          Item: {
            ...buildLockKey(this.keyPrefix, lock.threadId),
            entityType: "lock",
            expiresAtMs,
            keyPrefix: this.keyPrefix,
            threadId: lock.threadId,
            token: lock.token,
            ttl: toEpochSeconds(expiresAtMs),
          } satisfies LockItem,
          TableName: this.tableName,
        })
      );
    } catch (error) {
      if (isConditionalConflict(error)) {
        return false;
      }

      throw error;
    }

    return true;
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    this.ensureConnected();

    const result = await this.documentClient.send(
      new GetCommand({
        ConsistentRead: true,
        Key: buildCacheKey(this.keyPrefix, key),
        TableName: this.tableName,
      })
    );

    const item = result.Item as CacheItem | undefined;
    if (!item) {
      return null;
    }

    const expiresAtMs = item.expiresAtMs;
    if (expiresAtMs !== undefined && isLogicallyExpired(expiresAtMs)) {
      void this.deleteExpiredCacheKey(key, expiresAtMs);
      return null;
    }

    return item.payload as T;
  }

  async set<T = unknown>(key: string, value: T, ttlMs?: number): Promise<void> {
    this.ensureConnected();

    await this.documentClient.send(
      new PutCommand({
        Item: this.buildCacheItem(key, value, ttlMs),
        TableName: this.tableName,
      })
    );
  }

  async setIfNotExists(
    key: string,
    value: unknown,
    ttlMs?: number
  ): Promise<boolean> {
    this.ensureConnected();

    try {
      await this.documentClient.send(
        new PutCommand({
          ConditionExpression:
            "attribute_not_exists(pk) OR expiresAtMs <= :now",
          ExpressionAttributeValues: {
            ":now": Date.now(),
          },
          Item: this.buildCacheItem(key, value, ttlMs),
          TableName: this.tableName,
        })
      );
    } catch (error) {
      if (isConditionalConflict(error)) {
        return false;
      }

      throw error;
    }

    return true;
  }

  async delete(key: string): Promise<void> {
    this.ensureConnected();

    await this.documentClient.send(
      new DeleteCommand({
        Key: buildCacheKey(this.keyPrefix, key),
        TableName: this.tableName,
      })
    );
  }

  async appendToList(
    key: string,
    value: unknown,
    options?: { maxLength?: number; ttlMs?: number }
  ): Promise<void> {
    this.ensureConnected();

    await this.ensureListMeta(key);

    await this.withOptimisticRetries(async () => {
      const meta = await this.getListMeta(key);
      if (!meta) {
        throw new Error("List metadata missing after initialization.");
      }

      const now = Date.now();
      const expired = isLogicallyExpired(meta.expiresAtMs, now);
      const generation = expired ? meta.generation + 1 : meta.generation;
      const headSeq = expired ? 1 : meta.headSeq;
      const tailSeq = expired ? 0 : meta.tailSeq;
      const nextSequence = tailSeq + 1;
      const maxLength =
        options?.maxLength && options.maxLength > 0
          ? options.maxLength
          : Number.POSITIVE_INFINITY;
      const currentDepth = depthFromBounds(headSeq, tailSeq);
      const shouldTrim = Number.isFinite(maxLength) && currentDepth >= maxLength;
      const nextHeadSeq = shouldTrim ? headSeq + 1 : headSeq;
      const nextExpiresAtMs =
        options?.ttlMs !== undefined
          ? now + options.ttlMs
          : expired
            ? undefined
            : meta.expiresAtMs;

      const newMeta = this.buildListMetaItem(
        key,
        meta.version + 1,
        generation,
        nextHeadSeq,
        nextSequence,
        nextExpiresAtMs
      );

      const newEntry = this.buildListEntryItem(key, generation, nextSequence, value);

      const transactItems: NonNullable<TransactWriteCommandInput["TransactItems"]> =
        [
        {
          Put: {
            ConditionExpression: "version = :expectedVersion",
            ExpressionAttributeValues: {
              ":expectedVersion": meta.version,
            },
            Item: newMeta,
            TableName: this.tableName,
          },
        },
        {
          Put: {
            ConditionExpression:
              "attribute_not_exists(pk) AND attribute_not_exists(sk)",
            Item: newEntry,
            TableName: this.tableName,
          },
        },
        ];

      if (!expired && shouldTrim) {
        transactItems.push({
          Delete: {
            Key: buildListEntryKey(this.keyPrefix, key, generation, headSeq),
            TableName: this.tableName,
          },
        });
      }

      await this.documentClient.send(
        new TransactWriteCommand({
          TransactItems: transactItems,
        })
      );

      if (expired && depthFromBounds(meta.headSeq, meta.tailSeq) > 0) {
        void this.cleanupListGeneration(key, meta.generation, meta.headSeq, meta.tailSeq);
      }
    });
  }

  async getList<T = unknown>(key: string): Promise<T[]> {
    this.ensureConnected();

    const meta = await this.getListMeta(key);
    if (!meta || isLogicallyExpired(meta.expiresAtMs)) {
      return [];
    }

    if (depthFromBounds(meta.headSeq, meta.tailSeq) === 0) {
      return [];
    }

    const result = await this.documentClient.send(
      new QueryCommand({
        ConsistentRead: true,
        ExpressionAttributeValues: {
          ":pk": buildListMetaKey(this.keyPrefix, key).pk,
          ":startSk": buildListEntryKey(
            this.keyPrefix,
            key,
            meta.generation,
            meta.headSeq
          ).sk,
          ":endSk": buildListEntryKey(
            this.keyPrefix,
            key,
            meta.generation,
            meta.tailSeq
          ).sk,
        },
        KeyConditionExpression: "pk = :pk AND sk BETWEEN :startSk AND :endSk",
        TableName: this.tableName,
      })
    );

    return (result.Items ?? []).map((item) => (item as ListEntryItem).payload as T);
  }

  async enqueue(
    threadId: string,
    entry: QueueEntry,
    maxSize: number
  ): Promise<number> {
    this.ensureConnected();

    await this.ensureQueueMeta(threadId);
    await this.compactExpiredQueueHead(threadId);

    return this.withOptimisticRetries(async () => {
      const meta = await this.getQueueMeta(threadId);
      if (!meta) {
        throw new Error("Queue metadata missing after initialization.");
      }

      const safeMaxSize = Math.max(1, maxSize);
      const currentDepth = depthFromBounds(meta.headSeq, meta.tailSeq);
      const nextSequence = meta.tailSeq + 1;
      const shouldTrim = currentDepth >= safeMaxSize;
      const nextHeadSeq = shouldTrim ? meta.headSeq + 1 : meta.headSeq;
      const newMeta = this.buildQueueMetaItem(
        threadId,
        meta.version + 1,
        nextHeadSeq,
        nextSequence
      );

      const transactItems: NonNullable<TransactWriteCommandInput["TransactItems"]> =
        [
        {
          Put: {
            ConditionExpression: "version = :expectedVersion",
            ExpressionAttributeValues: {
              ":expectedVersion": meta.version,
            },
            Item: newMeta,
            TableName: this.tableName,
          },
        },
        {
          Put: {
            ConditionExpression:
              "attribute_not_exists(pk) AND attribute_not_exists(sk)",
            Item: this.buildQueueEntryItem(threadId, nextSequence, entry),
            TableName: this.tableName,
          },
        },
        ];

      if (shouldTrim) {
        transactItems.push({
          Delete: {
            Key: buildQueueEntryKey(this.keyPrefix, threadId, meta.headSeq),
            TableName: this.tableName,
          },
        });
      }

      await this.documentClient.send(
        new TransactWriteCommand({
          TransactItems: transactItems,
        })
      );

      return depthFromBounds(nextHeadSeq, nextSequence);
    });
  }

  async dequeue(threadId: string): Promise<QueueEntry | null> {
    this.ensureConnected();

    await this.compactExpiredQueueHead(threadId);

    return this.withOptimisticRetries(async () => {
      const meta = await this.getQueueMeta(threadId);
      if (!meta || depthFromBounds(meta.headSeq, meta.tailSeq) === 0) {
        return null;
      }

      const entry = await this.getQueueEntry(threadId, meta.headSeq);
      if (!entry) {
        throw conditionalConflictError(
          "Queue head entry missing; retrying dequeue."
        );
      }

      const newMeta = this.buildQueueMetaItem(
        threadId,
        meta.version + 1,
        meta.headSeq + 1,
        meta.tailSeq
      );

      await this.documentClient.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                ConditionExpression: "version = :expectedVersion",
                ExpressionAttributeValues: {
                  ":expectedVersion": meta.version,
                },
                Item: newMeta,
                TableName: this.tableName,
              },
            },
            {
              Delete: {
                Key: buildQueueEntryKey(this.keyPrefix, threadId, meta.headSeq),
                TableName: this.tableName,
              },
            },
          ],
        })
      );

      return entry.payload;
    });
  }

  async queueDepth(threadId: string): Promise<number> {
    this.ensureConnected();

    await this.compactExpiredQueueHead(threadId);

    const meta = await this.getQueueMeta(threadId);
    if (!meta) {
      return 0;
    }

    return depthFromBounds(meta.headSeq, meta.tailSeq);
  }

  private async validateTable(): Promise<void> {
    const result = await this.rawClient.send(
      new DescribeTableCommand({
        TableName: this.tableName,
      })
    );

    const keySchema = result.Table?.KeySchema ?? [];
    const partitionKey = keySchema.find((entry) => entry.KeyType === "HASH");
    const sortKey = keySchema.find((entry) => entry.KeyType === "RANGE");

    if (partitionKey?.AttributeName !== "pk" || sortKey?.AttributeName !== "sk") {
      throw new Error(
        `DynamoDB table "${this.tableName}" must use "pk" as HASH key and "sk" as RANGE key.`
      );
    }
  }

  private ensureConnected(): void {
    if (!this.connected) {
      throw new Error(
        "DynamoDbStateAdapter is not connected. Call connect() first."
      );
    }
  }

  private buildCacheItem(
    logicalKey: string,
    value: unknown,
    ttlMs?: number
  ): CacheItem {
    const expiresAtMs = ttlMs !== undefined ? Date.now() + ttlMs : undefined;
    return {
      ...buildCacheKey(this.keyPrefix, logicalKey),
      entityType: "cache",
      expiresAtMs,
      keyPrefix: this.keyPrefix,
      logicalKey,
      payload: value,
      ttl: expiresAtMs ? toEpochSeconds(expiresAtMs) : undefined,
    };
  }

  private buildQueueMetaItem(
    threadId: string,
    version: number,
    headSeq: number,
    tailSeq: number
  ): QueueMetaItem {
    return {
      ...buildQueueMetaKey(this.keyPrefix, threadId),
      entityType: "queue-meta",
      headSeq,
      keyPrefix: this.keyPrefix,
      tailSeq,
      threadId,
      version,
    };
  }

  private buildQueueEntryItem(
    threadId: string,
    sequence: number,
    entry: QueueEntry
  ): QueueEntryItem {
    return {
      ...buildQueueEntryKey(this.keyPrefix, threadId, sequence),
      entityType: "queue-entry",
      expiresAtMs: entry.expiresAt,
      keyPrefix: this.keyPrefix,
      payload: entry,
      sequence,
      threadId,
      ttl: toEpochSeconds(entry.expiresAt),
    };
  }

  private buildListMetaItem(
    logicalKey: string,
    version: number,
    generation: number,
    headSeq: number,
    tailSeq: number,
    expiresAtMs?: number
  ): ListMetaItem {
    return {
      ...buildListMetaKey(this.keyPrefix, logicalKey),
      entityType: "list-meta",
      expiresAtMs,
      generation,
      headSeq,
      keyPrefix: this.keyPrefix,
      logicalKey,
      tailSeq,
      version,
    };
  }

  private buildListEntryItem(
    logicalKey: string,
    generation: number,
    sequence: number,
    value: unknown
  ): ListEntryItem {
    return {
      ...buildListEntryKey(this.keyPrefix, logicalKey, generation, sequence),
      entityType: "list-entry",
      generation,
      keyPrefix: this.keyPrefix,
      logicalKey,
      payload: value,
      sequence,
    };
  }

  private async ensureQueueMeta(threadId: string): Promise<void> {
    const item = this.buildQueueMetaItem(threadId, 0, 1, 0);

    try {
      await this.documentClient.send(
        new PutCommand({
          ConditionExpression:
            "attribute_not_exists(pk) AND attribute_not_exists(sk)",
          Item: item,
          TableName: this.tableName,
        })
      );
    } catch (error) {
      if (!isConditionalConflict(error)) {
        throw error;
      }
    }
  }

  private async ensureListMeta(logicalKey: string): Promise<void> {
    const item = this.buildListMetaItem(logicalKey, 0, 1, 1, 0);

    try {
      await this.documentClient.send(
        new PutCommand({
          ConditionExpression:
            "attribute_not_exists(pk) AND attribute_not_exists(sk)",
          Item: item,
          TableName: this.tableName,
        })
      );
    } catch (error) {
      if (!isConditionalConflict(error)) {
        throw error;
      }
    }
  }

  private async getQueueMeta(threadId: string): Promise<QueueMetaItem | null> {
    const result = await this.documentClient.send(
      new GetCommand({
        ConsistentRead: true,
        Key: buildQueueMetaKey(this.keyPrefix, threadId),
        TableName: this.tableName,
      })
    );

    return (result.Item as QueueMetaItem | undefined) ?? null;
  }

  private async getListMeta(logicalKey: string): Promise<ListMetaItem | null> {
    const result = await this.documentClient.send(
      new GetCommand({
        ConsistentRead: true,
        Key: buildListMetaKey(this.keyPrefix, logicalKey),
        TableName: this.tableName,
      })
    );

    return (result.Item as ListMetaItem | undefined) ?? null;
  }

  private async getQueueEntry(
    threadId: string,
    sequence: number
  ): Promise<QueueEntryItem | null> {
    const result = await this.documentClient.send(
      new GetCommand({
        ConsistentRead: true,
        Key: buildQueueEntryKey(this.keyPrefix, threadId, sequence),
        TableName: this.tableName,
      })
    );

    return (result.Item as QueueEntryItem | undefined) ?? null;
  }

  private async compactExpiredQueueHead(threadId: string): Promise<void> {
    while (true) {
      const meta = await this.getQueueMeta(threadId);
      if (!meta || depthFromBounds(meta.headSeq, meta.tailSeq) === 0) {
        return;
      }

      const headEntry = await this.getQueueEntry(threadId, meta.headSeq);
      if (headEntry && !isLogicallyExpired(headEntry.expiresAtMs)) {
        return;
      }

      const nextMeta = this.buildQueueMetaItem(
        threadId,
        meta.version + 1,
        meta.headSeq + 1,
        meta.tailSeq
      );

      try {
        const transactItems: NonNullable<
          TransactWriteCommandInput["TransactItems"]
        > = [
          {
            Put: {
              ConditionExpression: "version = :expectedVersion",
              ExpressionAttributeValues: {
                ":expectedVersion": meta.version,
              },
              Item: nextMeta,
              TableName: this.tableName,
            },
          },
        ];

        if (headEntry) {
          transactItems.push({
            Delete: {
              Key: buildQueueEntryKey(this.keyPrefix, threadId, meta.headSeq),
              TableName: this.tableName,
            },
          });
        }

        await this.documentClient.send(
          new TransactWriteCommand({
            TransactItems: transactItems,
          })
        );
      } catch (error) {
        if (isConditionalConflict(error)) {
          continue;
        }

        throw error;
      }
    }
  }

  private async cleanupListGeneration(
    logicalKey: string,
    generation: number,
    startSeq: number,
    endSeq: number
  ): Promise<void> {
    if (depthFromBounds(startSeq, endSeq) === 0) {
      return;
    }

    const pk = buildListMetaKey(this.keyPrefix, logicalKey).pk;
    let exclusiveStartKey: Record<string, unknown> | undefined;

    try {
      do {
        const result = await this.documentClient.send(
          new QueryCommand({
            ExclusiveStartKey: exclusiveStartKey,
            ExpressionAttributeValues: {
              ":pk": pk,
              ":startSk": buildListEntryKey(
                this.keyPrefix,
                logicalKey,
                generation,
                startSeq
              ).sk,
              ":endSk": buildListEntryKey(
                this.keyPrefix,
                logicalKey,
                generation,
                endSeq
              ).sk,
            },
            KeyConditionExpression:
              "pk = :pk AND sk BETWEEN :startSk AND :endSk",
            ProjectionExpression: "pk, sk",
            TableName: this.tableName,
          })
        );

        const items = result.Items ?? [];
        for (let index = 0; index < items.length; index += 25) {
          const batch = items.slice(index, index + 25);
          if (batch.length === 0) {
            continue;
          }

          await this.documentClient.send(
            new BatchWriteCommand({
              RequestItems: {
                [this.tableName]: batch.map((item) => ({
                  DeleteRequest: {
                    Key: {
                      pk: item.pk,
                      sk: item.sk,
                    },
                  },
                })),
              },
            })
          );
        }

        exclusiveStartKey = result.LastEvaluatedKey;
      } while (exclusiveStartKey);
    } catch (error) {
      this.logger.warn("Failed to clean up expired list generation", {
        error,
        generation,
        logicalKey,
      });
    }
  }

  private async deleteExpiredCacheKey(
    logicalKey: string,
    expectedExpiresAtMs: number
  ): Promise<void> {
    try {
      await this.documentClient.send(
        new DeleteCommand({
          ConditionExpression: "expiresAtMs = :expectedExpiresAtMs",
          ExpressionAttributeValues: {
            ":expectedExpiresAtMs": expectedExpiresAtMs,
          },
          Key: buildCacheKey(this.keyPrefix, logicalKey),
          TableName: this.tableName,
        })
      );
    } catch (error) {
      if (isConditionalConflict(error)) {
        return;
      }

      this.logger.warn("Failed to delete expired cache item", {
        error,
        logicalKey,
      });
    }
  }

  private async withOptimisticRetries<T>(
    operation: () => Promise<T>
  ): Promise<T> {
    for (let attempt = 1; attempt <= MAX_RETRY_ATTEMPTS; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        if (!isConditionalConflict(error) || attempt === MAX_RETRY_ATTEMPTS) {
          throw error;
        }

        await sleep(backoffMs(attempt));
      }
    }

    throw new Error("Unreachable retry state.");
  }
}

export function createDynamoDbState(
  options: DynamoDbStateAdapterOptions
): DynamoDbStateAdapter {
  return new DynamoDbStateAdapter(options);
}

function depthFromBounds(headSeq: number, tailSeq: number): number {
  return tailSeq >= headSeq ? tailSeq - headSeq + 1 : 0;
}

function toEpochSeconds(expiresAtMs: number): number {
  return Math.ceil(expiresAtMs / 1000);
}

function isLogicallyExpired(
  expiresAtMs?: number,
  now: number = Date.now()
): boolean {
  return expiresAtMs !== undefined && expiresAtMs <= now;
}

function isConditionalConflict(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  if (error.name === "ConditionalCheckFailedException") {
    return true;
  }

  if (error.name !== "TransactionCanceledException") {
    return false;
  }

  const maybeReasons = error as Error & {
    CancellationReasons?: Array<{ Code?: string }>;
  };

  return (
    maybeReasons.CancellationReasons?.some(
      (reason) => reason.Code === "ConditionalCheckFailed"
    ) ?? false
  );
}

function backoffMs(attempt: number): number {
  return attempt * 10 + Math.floor(Math.random() * 10);
}

function conditionalConflictError(message: string): Error {
  const error = new Error(message);
  error.name = "ConditionalCheckFailedException";
  return error;
}
