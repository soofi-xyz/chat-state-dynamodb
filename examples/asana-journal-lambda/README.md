# examples/asana-journal-lambda

End-to-end reference app that pairs:

- [`@soofi-xyz/chat-state-dynamodb`](../../packages/chat-state-dynamodb) — DynamoDB-backed Chat SDK `StateAdapter` implementation.
- [`@soofi-xyz/chat-state-dynamodb-cdk`](../../packages/chat-state-dynamodb-cdk) — CDK construct that provisions the recommended single-table schema.
- [`@soofi-xyz/chat-adapter-asana`](https://www.npmjs.com/package/@soofi-xyz/chat-adapter-asana) — Asana chat adapter.
- [`@soofi-xyz/chat-adapter-asana-cdk`](https://www.npmjs.com/package/@soofi-xyz/chat-adapter-asana-cdk) — Asana webhook CDK construct.

## Use case

A **"thread journal" bot** whose memory lives in DynamoDB, so it survives
Lambda cold starts and scales horizontally across concurrent webhook
invocations:

- When assigned an Asana task it subscribes to the thread (via
  `StateAdapter.subscribe`) and writes the task description to a
  per-thread DynamoDB-backed append-only list (`StateAdapter.appendToList`).
- Every subsequent comment on the subscribed thread is persisted as a new
  journal entry and acknowledged with an eye reaction and a comment
  reporting the current entry count.
- When the sender posts `/history`, the bot reads the full list from
  DynamoDB and posts a summary.
- When the task is marked complete, the bot reacts via the Chat SDK
  `onReaction` hook and posts a final acknowledgement.

This use case deliberately exercises the pieces of the Chat SDK `StateAdapter`
contract that **require cross-invocation persistence** (`subscribe`,
`isSubscribed`, `appendToList`, `getList`) — swapping in `@chat-adapter/state-memory`
here would break after the first Lambda cold start.

## Prerequisites

- An Asana workspace, two PATs (bot + sender), their GIDs.
- AWS credentials via AWS profile (defaults to `elephant-cursor`).
- Node.js 22+ and `pnpm` 10+.

## Environment

`.env` at the repo root (already present) is auto-loaded by the e2e test.
For deploy commands you can source it manually:

```bash
set -a
. ./.env
set +a
export AWS_PROFILE=elephant-cursor
```

Required vars:

- `ASANA_PAT` — bot PAT.
- `ASANA_PAT_SENDER` — test-user PAT (must be a different Asana user).
- `ASANA_WORKSPACE_GID`.

## Deploy

From the repo root:

```bash
pnpm install
pnpm build
set -a; . ./.env; set +a
AWS_PROFILE=elephant-cursor pnpm --filter @examples/asana-journal-lambda run deploy
```

This synthesises and deploys the `AsanaJournalDynamoDbExample` stack, which:

1. Provisions the recommended single-table DynamoDB schema via the
   `ChatStateDynamoDbTable` construct (with `deletionProtection: false`
   and `RemovalPolicy.DESTROY` so the example can be torn down cleanly).
2. Creates a Node.js 22 Lambda running the handler bundled by `tsup`.
3. Grants the Lambda read/write on the state table.
4. Wires the Asana webhook (HTTP API + secret + custom resource
   registration) via `AsanaChatWebhook`.

Stack outputs:

- `WebhookUrl`, `WebhookGid`, `WebhookSecretArn` — Asana side.
- `TableName`, `TableArn`, `KeyPrefix` — DynamoDB state.

## Run the end-to-end test

```bash
AWS_PROFILE=elephant-cursor pnpm --filter @examples/asana-journal-lambda run test:e2e
```

The harness:

1. Reads `.env` at the repo root.
2. Uses the `elephant-cursor` AWS profile.
3. Looks up stack outputs via CloudFormation `DescribeStacks`.
4. Creates a task as `ASANA_PAT_SENDER`, assigns to the bot.
5. Waits for the bot's initial DynamoDB-aware reply.
6. Verifies the DynamoDB state table directly (via
   `createDynamoDbState` → `isSubscribed` / `getList`) to confirm the
   subscription and journal seed entry exist.
7. Posts three comments, checking after each one that the DynamoDB
   journal list grew and the bot posted an acknowledgement with the
   correct running total.
8. Posts `/history`, confirming the bot's summary contains every
   previously posted comment.
9. Validates every entry in the DynamoDB list (task description plus
   comments, in order).
10. Completes the task and verifies the `onReaction` hook triggers the
    `Journal sealed in DynamoDB` comment.

Any assertion failure aborts with a non-zero exit code.

## Destroy

```bash
AWS_PROFILE=elephant-cursor pnpm --filter @examples/asana-journal-lambda run destroy
```

This removes the webhook registration (via the custom resource `Delete`),
deletes the DynamoDB table (the construct is configured with
`RemovalPolicy.DESTROY` for this example), and tears down the rest of
the stack.
