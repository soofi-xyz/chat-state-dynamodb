import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
} from "aws-cdk-lib";
import {
  Code,
  Function as LambdaFunction,
  Runtime,
} from "aws-cdk-lib/aws-lambda";
import { RetentionDays } from "aws-cdk-lib/aws-logs";
import { AsanaChatWebhook } from "@soofi-xyz/chat-adapter-asana-cdk";
import { ChatStateDynamoDbTable } from "@soofi-xyz/chat-state-dynamodb-cdk";
import type { Construct } from "constructs";

export interface AsanaJournalLambdaStackProps extends StackProps {
  readonly accessToken: string;
  readonly workspaceGid: string;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Example stack that pairs:
 *   • @soofi-xyz/chat-state-dynamodb-cdk (DynamoDB table for Chat SDK state)
 *   • @soofi-xyz/chat-adapter-asana-cdk (Asana webhook + API Gateway wiring)
 * to run a Lambda-hosted bot whose state (subscriptions + per-thread message
 * journal list) persists across Lambda cold starts in DynamoDB.
 */
export class AsanaJournalLambdaStack extends Stack {
  public readonly handler: LambdaFunction;
  public readonly webhook: AsanaChatWebhook;
  public readonly stateTable: ChatStateDynamoDbTable;

  constructor(
    scope: Construct,
    id: string,
    props: AsanaJournalLambdaStackProps
  ) {
    super(scope, id, props);

    // Override defaults for an ephemeral example stack so the stack can be
    // destroyed cleanly after the e2e test has run.
    this.stateTable = new ChatStateDynamoDbTable(this, "ChatStateTable", {
      deletionProtection: false,
      removalPolicy: RemovalPolicy.DESTROY,
      pointInTimeRecoverySpecification: {
        pointInTimeRecoveryEnabled: false,
      },
    });

    const handlerAssetPath = path.resolve(__dirname, "..", "dist");
    this.handler = new LambdaFunction(this, "WebhookHandler", {
      runtime: Runtime.NODEJS_22_X,
      handler: "handler.handler",
      code: Code.fromAsset(handlerAssetPath),
      // Must exceed the handler's 20s sleep plus Asana API round-trip time
      // and Chat SDK lock acquisition overhead.
      timeout: Duration.seconds(60),
      memorySize: 512,
      logRetention: RetentionDays.ONE_WEEK,
      environment: {
        ASANA_WORKSPACE_GID: props.workspaceGid,
        CHAT_STATE_TABLE_NAME: this.stateTable.table.tableName,
        CHAT_STATE_KEY_PREFIX: "chat-sdk-example",
        NODE_OPTIONS: "--enable-source-maps",
      },
    });

    this.stateTable.table.grantReadWriteData(this.handler);

    this.webhook = new AsanaChatWebhook(this, "AsanaWebhook", {
      handler: this.handler,
      accessToken: props.accessToken,
      workspaceGid: props.workspaceGid,
    });

    new CfnOutput(this, "WebhookUrl", {
      value: this.webhook.webhookUrl,
      description: "Asana webhook target URL",
    });
    new CfnOutput(this, "WebhookGid", {
      value: this.webhook.webhookGid,
      description: "Asana webhook registration GID",
    });
    new CfnOutput(this, "WebhookSecretArn", {
      value: this.webhook.webhookSecret.secretArn,
      description: "Secrets Manager secret ARN for the webhook signing key",
    });
    new CfnOutput(this, "TableName", {
      value: this.stateTable.table.tableName,
      description: "DynamoDB table name used by the Chat SDK state adapter",
    });
    new CfnOutput(this, "TableArn", {
      value: this.stateTable.table.tableArn,
      description: "DynamoDB table ARN used by the Chat SDK state adapter",
    });
    new CfnOutput(this, "KeyPrefix", {
      value: "chat-sdk-example",
      description: "Chat SDK state adapter key prefix",
    });
    new CfnOutput(this, "HandlerLogGroupName", {
      value: this.handler.logGroup.logGroupName,
      description:
        "CloudWatch Logs group name for the webhook handler — used by the " +
        "e2e test to verify Chat SDK lock-contention warnings.",
    });
  }
}
