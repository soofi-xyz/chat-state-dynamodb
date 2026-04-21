import { RemovalPolicy } from "aws-cdk-lib";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import { Construct } from "constructs";

export interface ChatStateDynamoDbTableProps
  extends Omit<dynamodb.TableProps, "partitionKey" | "sortKey"> {}

export class ChatStateDynamoDbTable extends Construct {
  readonly table: dynamodb.Table;

  constructor(
    scope: Construct,
    id: string,
    props: ChatStateDynamoDbTableProps = {}
  ) {
    super(scope, id);

    this.table = new dynamodb.Table(this, "Resource", {
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      contributorInsightsSpecification: {
        enabled: true,
      },
      deletionProtection: true,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      pointInTimeRecoverySpecification: {
        pointInTimeRecoveryEnabled: true,
      },
      removalPolicy: RemovalPolicy.RETAIN,
      timeToLiveAttribute: "ttl",
      ...props,
      partitionKey: {
        name: "pk",
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: "sk",
        type: dynamodb.AttributeType.STRING,
      },
    });
  }
}
