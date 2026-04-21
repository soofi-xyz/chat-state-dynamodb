import { App, Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { ChatStateDynamoDbTable } from "../src/index";

describe("ChatStateDynamoDbTable", () => {
  it("synthesizes the recommended table defaults", () => {
    const app = new App();
    const stack = new Stack(app, "TestStack");

    new ChatStateDynamoDbTable(stack, "ChatStateTable");

    const template = Template.fromStack(stack);

    template.hasResourceProperties("AWS::DynamoDB::Table", {
      BillingMode: "PAY_PER_REQUEST",
      ContributorInsightsSpecification: {
        Enabled: true,
      },
      DeletionProtectionEnabled: true,
      KeySchema: [
        { AttributeName: "pk", KeyType: "HASH" },
        { AttributeName: "sk", KeyType: "RANGE" },
      ],
      PointInTimeRecoverySpecification: {
        PointInTimeRecoveryEnabled: true,
      },
      SSESpecification: {
        SSEEnabled: true,
      },
      TimeToLiveSpecification: {
        AttributeName: "ttl",
        Enabled: true,
      },
    });
  });

  it("exposes the underlying table", () => {
    const app = new App();
    const stack = new Stack(app, "ExposeStack");
    const construct = new ChatStateDynamoDbTable(stack, "ChatStateTable");

    expect(construct.table.tableName).toBeDefined();
  });
});
