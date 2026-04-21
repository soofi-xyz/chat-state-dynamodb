import { setTimeout as sleep } from "node:timers/promises";
import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
  Context,
} from "aws-lambda";
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from "@aws-sdk/client-secrets-manager";
import {
  proxyEventToWebRequest,
  webResponseToProxyResult,
} from "@aws-lambda-powertools/event-handler/http";
import { Chat } from "chat";
import {
  createAsanaAdapter,
  SecretsManagerWebhookSecretStore,
} from "@soofi-xyz/chat-adapter-asana";
import { createDynamoDbState } from "@soofi-xyz/chat-state-dynamodb";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";

// Chat SDK holds the per-thread lock for the entire duration of the user
// handler. Sleeping here keeps the lock held long enough to demonstrate
// contention, but must stay below Chat SDK's DEFAULT_LOCK_TTL_MS (30s) so
// the lock does not silently expire mid-handler.
const HANDLER_SLEEP_MS = 20_000;

const secretsManager = new SecretsManagerClient({});

const resolveAsanaPat = async (): Promise<string> => {
  const inline = process.env.ASANA_PAT ?? process.env.ASANA_ACCESS_TOKEN;
  if (inline) return inline;
  const arn = process.env.ASANA_PAT_SECRET_ARN;
  if (!arn) {
    throw new Error(
      "Asana access token missing. Set ASANA_PAT or ASANA_PAT_SECRET_ARN."
    );
  }
  const response = await secretsManager.send(
    new GetSecretValueCommand({ SecretId: arn })
  );
  if (!response.SecretString) {
    throw new Error("ASANA_PAT_SECRET_ARN secret is empty.");
  }
  try {
    const parsed = JSON.parse(response.SecretString) as {
      accessToken?: string;
    };
    if (parsed.accessToken) return parsed.accessToken;
  } catch {
    /* plain text */
  }
  return response.SecretString;
};

const requireEnv = (key: string): string => {
  const value = process.env[key];
  if (!value) throw new Error(`Missing required env var: ${key}`);
  return value;
};

const asana = createAsanaAdapter({
  accessToken: await resolveAsanaPat(),
  workspaceGid: requireEnv("ASANA_WORKSPACE_GID"),
  webhookSecretStore: new SecretsManagerWebhookSecretStore({
    secretArn: requireEnv("ASANA_WEBHOOK_SECRET_ARN"),
    client: secretsManager,
  }),
});

const state = createDynamoDbState({
  tableName: requireEnv("CHAT_STATE_TABLE_NAME"),
  region: process.env.AWS_REGION ?? "us-east-1",
  keyPrefix: process.env.CHAT_STATE_KEY_PREFIX,
  credentials: fromNodeProviderChain(),
});

// Chat SDK is wired to the DynamoDB state adapter. All lock/subscription
// bookkeeping is done by the SDK via `state` — this handler never calls
// `state.*` directly.
const chat = new Chat({
  adapters: { asana },
  state,
  userName: process.env.ASANA_BOT_USER_NAME ?? "asana-journal-bot",
  logger: "info",
});

const holdLockAndReply = async (
  thread: { id: string; post: (msg: { markdown: string }) => Promise<unknown> },
  origin: string
): Promise<void> => {
  console.log(`[handler] ${origin}: holding lock`, { threadId: thread.id });
  await thread.post({
    markdown:
      `Got ${origin} — holding the thread lock for ${HANDLER_SLEEP_MS / 1000}s ` +
      `(via the DynamoDB state adapter). Any other event that arrives in ` +
      `this window must fail to acquire the lock.`,
  });
  // The Chat SDK has already acquired the per-thread lock via the state
  // adapter. Sleeping here keeps the lock held long enough to guarantee a
  // conflict when a second webhook lands on the same thread.
  await sleep(HANDLER_SLEEP_MS);
  console.log(`[handler] ${origin}: releasing lock`, { threadId: thread.id });
  await thread.post({
    markdown: `Released the thread lock after ${HANDLER_SLEEP_MS / 1000}s.`,
  });
};

chat.onNewMention(async (thread) => {
  await holdLockAndReply(thread, "new-mention");
});

chat.onSubscribedMessage(async (thread) => {
  await holdLockAndReply(thread, "subscribed-message");
});

export const handler = async (
  event: APIGatewayProxyEventV2,
  _context: Context
): Promise<APIGatewayProxyStructuredResultV2> => {
  try {
    const parsed = event.body ? JSON.parse(event.body) : {};
    const summary = (parsed.events ?? []).map(
      (ev: Record<string, unknown>, index: number) => ({
        index,
        action: ev.action,
        resource: (ev.resource as { resource_type?: string })?.resource_type,
        resource_subtype: (ev.resource as { resource_subtype?: string })
          ?.resource_subtype,
        change_field: (ev.change as { field?: string })?.field,
        parent_type: (ev.parent as { resource_type?: string })?.resource_type,
      })
    );
    console.log("[handler] incoming webhook events", {
      count: summary.length,
      events: summary,
    });
  } catch {
    /* non-JSON bodies (e.g. handshake) are fine */
  }
  const request = proxyEventToWebRequest(event);
  const pending: Array<Promise<unknown>> = [];
  const response = await chat.webhooks.asana(request, {
    waitUntil: (task) => {
      pending.push(
        task.catch((err) => {
          console.error("[handler] pending task failed", err);
        })
      );
    },
  });
  const result = await webResponseToProxyResult(response, "ApiGatewayV2");
  if (pending.length > 0) {
    await Promise.all(pending);
  }
  return result;
};
