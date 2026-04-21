# chat-state-dynamodb-cdk

AWS CDK construct for the DynamoDB table used by `chat-state-dynamodb`.

## Installation

```bash
pnpm add chat-state-dynamodb-cdk aws-cdk-lib constructs
```

## Usage

```ts
import { App, Stack } from "aws-cdk-lib";
import { ChatStateDynamoDbTable } from "chat-state-dynamodb-cdk";

const app = new App();
const stack = new Stack(app, "ChatStateStack");

const stateTable = new ChatStateDynamoDbTable(stack, "ChatStateTable");
```

The construct exposes the provisioned table as `.table`, so consumers can attach IAM grants or pass `table.tableName` into runtime configuration.
