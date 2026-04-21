# @soofi-xyz/chat-state-dynamodb

DynamoDB-backed state adapter for the Chat SDK.

## Installation

```bash
pnpm add @soofi-xyz/chat-state-dynamodb chat @aws-sdk/credential-providers
```

## Usage

```ts
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { Chat } from "chat";
import { createDynamoDbState } from "@soofi-xyz/chat-state-dynamodb";

const state = createDynamoDbState({
  tableName: "chat-state",
  region: "us-east-1",
  credentials: fromNodeProviderChain(),
});

const chat = new Chat({
  userName: "my-bot",
  adapters: {},
  state,
});
```

## Configuration

- `tableName`: DynamoDB table name.
- `region`: AWS region for the DynamoDB client.
- `credentials`: AWS SDK credential identity or credential provider.
- `endpoint`: Optional DynamoDB endpoint override.
- `keyPrefix`: Optional namespace prefix. Defaults to `chat-sdk`.
- `logger`: Optional Chat SDK logger.
- `dynamoDbClientConfig`: Extra DynamoDB client config, excluding `region`, `credentials`, and `endpoint`.

## Table Schema

The adapter expects a single table with:

- partition key `pk` (`S`)
- sort key `sk` (`S`)
- TTL attribute `ttl` (`N`, epoch seconds)

TTL is treated as background cleanup only. The adapter enforces logical expiry with `expiresAtMs` values on reads and writes.

## Data Model

- Thread subscriptions
- Distributed locks
- Cache values
- Append-only lists
- Per-thread queues

All entities are stored in the same table and namespaced by `keyPrefix`.
