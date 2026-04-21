# state-adapter-dynamodb

Standalone TypeScript monorepo for a DynamoDB-backed [Chat SDK](https://github.com/vercel/chat) state adapter and a matching AWS CDK construct.

## Packages

- `@soofi-xyz/chat-state-dynamodb`: DynamoDB implementation of the Chat SDK `StateAdapter` interface.
- `@soofi-xyz/chat-state-dynamodb-cdk`: CDK construct that provisions the recommended single-table schema.

## Development

```bash
corepack pnpm install
corepack pnpm build
corepack pnpm typecheck
corepack pnpm test
```

## Package Map

- [packages/chat-state-dynamodb](./packages/chat-state-dynamodb)
- [packages/chat-state-dynamodb-cdk](./packages/chat-state-dynamodb-cdk)
