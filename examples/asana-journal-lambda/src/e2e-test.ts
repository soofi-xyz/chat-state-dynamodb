/**
 * End-to-end test for examples/asana-journal-lambda.
 *
 * This test makes NO direct calls to the state adapter. It only drives the
 * bot via Asana and observes side effects through:
 *   - Asana stories (to confirm the Chat SDK responded to the first mention)
 *   - CloudWatch Logs for the Lambda handler (to confirm the Chat SDK's
 *     lock-contention warning fired for the racing second mention)
 *
 * This proves the Chat SDK is wired correctly to the DynamoDB state
 * adapter's lock API — if the adapter's `acquireLock` / `releaseLock` were
 * broken, the second invocation would race through (no warning) or the
 * first would never release the lock (no "Released" reply).
 *
 * Flow:
 *   1. Read the deployed stack's outputs via CloudFormation (webhook URL,
 *      webhook signing secret ARN, Lambda log group). ASANA_PAT /
 *      ASANA_PAT_SENDER / ASANA_WORKSPACE_GID are loaded from the repo-root
 *      `.env` by `tsx --env-file` (see package.json's `test:e2e` script).
 *   3. Fetch the webhook signing secret from Secrets Manager.
 *   4. Create a task as the sender, assigned to the bot — Asana sends
 *      webhook #1 → Chat SDK acquires the per-thread DynamoDB lock and
 *      sleeps 20s inside the handler.
 *   5. Wait for the bot's "holding the thread lock" Asana reply (this is
 *      our evidence that webhook #1 currently holds the lock).
 *   6. Post a second comment via the Asana API — this gives us a real,
 *      unique story GID — then immediately fire a signed synthetic
 *      `story.added` webhook for that story, signed with the same HMAC
 *      secret the Lambda verifies, and POSTed directly at the webhook
 *      URL. Using a brand-new story GID matters: the Chat SDK dedupes by
 *      message ID before attempting to acquire a lock, so reusing the
 *      task GID from mention #1 would be silently dropped as a duplicate.
 *      Going direct also bypasses Asana's 30-60s webhook-batching delay
 *      and guarantees the second invocation arrives while the lock is
 *      held.
 *   7. Poll CloudWatch Logs for the Chat SDK's
 *      `"Could not acquire lock on thread"` warning (proves webhook #2 was
 *      rejected by the state adapter's lock).
 *   8. Wait for the bot's "Released the thread lock" reply (proves the
 *      lock was released cleanly by webhook #1 after 20s).
 *   9. Clean up: complete the task.
 */
import { createHmac } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  CloudFormationClient,
  DescribeStacksCommand,
} from "@aws-sdk/client-cloudformation";
import {
  CloudWatchLogsClient,
  FilterLogEventsCommand,
} from "@aws-sdk/client-cloudwatch-logs";
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { fromIni } from "@aws-sdk/credential-providers";
import { createAsanaClient } from "@soofi-xyz/chat-adapter-asana";

const log = (message: string, extra?: unknown): void => {
  const ts = new Date().toISOString();
  if (extra !== undefined) {
    console.log(`[${ts}] ${message}`, extra);
  } else {
    console.log(`[${ts}] ${message}`);
  }
};

const requireEnv = (key: string): string => {
  const value = process.env[key];
  if (!value) throw new Error(`Missing required env var: ${key}`);
  return value;
};

const STACK_NAME = process.env.STACK_NAME ?? "AsanaJournalDynamoDbExample";
const AWS_PROFILE = process.env.AWS_PROFILE ?? "elephant-cursor";
const AWS_REGION = process.env.AWS_REGION ?? "us-east-1";

const STORY_POLL_INTERVAL_MS = 3_000;
const STORY_POLL_TIMEOUT_MS = 90_000;

const LOG_POLL_INTERVAL_MS = 3_000;
const LOG_POLL_TIMEOUT_MS = 60_000;

const LOCK_WARNING_TEXT = "Could not acquire lock on thread";

interface Story {
  gid: string;
  created_at?: string | null;
  type: string;
  resource_subtype?: string | null;
  text?: string | null;
  html_text?: string | null;
  is_edited?: boolean | null;
  created_by?: {
    gid: string;
    name?: string | null;
    email?: string | null;
  } | null;
  resource_type?: string;
}

interface StackOutputs {
  webhookUrl: string;
  webhookGid: string;
  webhookSecretArn: string;
  logGroupName: string;
}

const fetchStackOutputs = async (): Promise<StackOutputs> => {
  const cfn = new CloudFormationClient({
    region: AWS_REGION,
    credentials: fromIni({ profile: AWS_PROFILE }),
  });
  const response = await cfn.send(
    new DescribeStacksCommand({ StackName: STACK_NAME })
  );
  const stack = response.Stacks?.[0];
  if (!stack) {
    throw new Error(`CloudFormation stack ${STACK_NAME} not found.`);
  }
  const outputs = stack.Outputs ?? [];
  const pick = (key: string): string => {
    const match = outputs.find((o) => o.OutputKey === key);
    if (!match?.OutputValue) {
      throw new Error(`Stack output ${key} missing on ${STACK_NAME}`);
    }
    return match.OutputValue;
  };
  return {
    webhookUrl: pick("WebhookUrl"),
    webhookGid: pick("WebhookGid"),
    webhookSecretArn: pick("WebhookSecretArn"),
    logGroupName: pick("HandlerLogGroupName"),
  };
};

const fetchWebhookSigningSecret = async (
  secretArn: string
): Promise<string> => {
  const client = new SecretsManagerClient({
    region: AWS_REGION,
    credentials: fromIni({ profile: AWS_PROFILE }),
  });
  const response = await client.send(
    new GetSecretValueCommand({ SecretId: secretArn })
  );
  const raw = response.SecretString;
  if (!raw) {
    throw new Error(
      `Secret ${secretArn} has no SecretString. Has the Asana webhook ` +
        `handshake completed? Check the stack deployment logs.`
    );
  }
  // The adapter's SecretsManagerWebhookSecretStore defaults to a JSON
  // envelope `{ "secret": "<real-secret>" }`; fall back to the raw string
  // for plain-text stores.
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const candidate = parsed.secret ?? parsed.value;
    if (typeof candidate === "string" && candidate.length > 0) {
      return candidate;
    }
  } catch {
    /* not JSON */
  }
  return raw;
};

const pollForStory = async (
  client: ReturnType<typeof createAsanaClient>,
  taskGid: string,
  predicate: (story: Story) => boolean,
  description: string,
  timeoutMs: number = STORY_POLL_TIMEOUT_MS
): Promise<Story> => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const page = (await client.stories.listForTask(taskGid, {
      select: {
        type: true,
        text: true,
        html_text: true,
        created_at: true,
        is_edited: true,
        resource_subtype: true,
        created_by: { name: true, email: true },
      },
    })) as { data: Story[] };
    const match = page.data.find(predicate);
    if (match) return match;
    await delay(STORY_POLL_INTERVAL_MS);
  }
  throw new Error(`Timed out waiting for: ${description}`);
};

const pollForLockWarning = async (
  logsClient: CloudWatchLogsClient,
  logGroupName: string,
  startTimeMs: number,
  description: string
): Promise<string> => {
  const start = Date.now();
  while (Date.now() - start < LOG_POLL_TIMEOUT_MS) {
    const result = await logsClient.send(
      new FilterLogEventsCommand({
        logGroupName,
        startTime: startTimeMs,
        filterPattern: `"${LOCK_WARNING_TEXT}"`,
      })
    );
    const match = result.events?.find((event) =>
      (event.message ?? "").includes(LOCK_WARNING_TEXT)
    );
    if (match?.message) {
      return match.message;
    }
    await delay(LOG_POLL_INTERVAL_MS);
  }
  throw new Error(`Timed out waiting for: ${description}`);
};

const postSyntheticWebhook = async (
  webhookUrl: string,
  webhookSecret: string,
  payload: unknown
): Promise<void> => {
  const body = JSON.stringify(payload);
  const signature = createHmac("sha256", webhookSecret)
    .update(body, "utf8")
    .digest("hex");
  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hook-signature": signature,
    },
    body,
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "<no body>");
    throw new Error(
      `Synthetic webhook POST failed: ${response.status} ${response.statusText} — ${text}`
    );
  }
};

const main = async (): Promise<void> => {
  const botPat = requireEnv("ASANA_PAT");
  const senderPat = requireEnv("ASANA_PAT_SENDER");
  const workspaceGid = requireEnv("ASANA_WORKSPACE_GID");

  log(`Using CloudFormation stack: ${STACK_NAME} (profile ${AWS_PROFILE})`);
  const outputs = await fetchStackOutputs();
  log(`Stack outputs`, outputs);

  log("Fetching webhook signing secret from Secrets Manager...");
  const webhookSigningSecret = await fetchWebhookSigningSecret(
    outputs.webhookSecretArn
  );
  log(
    `Webhook signing secret resolved (length=${webhookSigningSecret.length}).`
  );

  const logsClient = new CloudWatchLogsClient({
    region: AWS_REGION,
    credentials: fromIni({ profile: AWS_PROFILE }),
  });

  const botClient = createAsanaClient({ accessToken: botPat });
  const senderClient = createAsanaClient({ accessToken: senderPat });

  log("Resolving bot/sender users...");
  const bot = (await botClient.users.getMe()) as {
    gid: string;
    name?: string;
  };
  const sender = (await senderClient.users.getMe()) as {
    gid: string;
    name?: string;
  };
  log(`Bot=${bot.name} (${bot.gid}), Sender=${sender.name} (${sender.gid})`);
  if (bot.gid === sender.gid) {
    throw new Error(
      "ASANA_PAT and ASANA_PAT_SENDER must belong to different Asana users."
    );
  }

  // Only events after this time are relevant — ignore any stale lock
  // warnings from previous test runs on the same log group.
  const testStartTimeMs = Date.now();

  const taskName = `[e2e-lock] asana-journal-dynamodb ${new Date().toISOString()}`;
  log(
    `Creating task "${taskName}" as sender, assigned to the bot (mention #1)...`
  );
  const task = (await senderClient.tasks.create({
    workspace: workspaceGid,
    assignee: bot.gid,
    name: taskName,
    notes:
      "End-to-end test: proves Chat SDK correctly uses the DynamoDB state " +
      "adapter's lock API. The handler sleeps 20s while holding the " +
      "per-thread lock; a second synthetic webhook posted directly should " +
      "fail to acquire the lock.",
  })) as { gid: string; permalink_url?: string | null };
  const taskUrl =
    task.permalink_url ?? `https://app.asana.com/0/0/${task.gid}/f`;
  log(`Task created: ${task.gid}`);
  log(`Inspect in Asana: ${taskUrl}`);

  try {
    log(
      "Waiting for the bot's 'holding the thread lock' reply " +
        "(proves mention #1 acquired the DynamoDB lock)..."
    );
    const firstBotReply = await pollForStory(
      senderClient,
      task.gid,
      (story) =>
        story.type === "comment" &&
        story.created_by?.gid === bot.gid &&
        typeof story.html_text === "string" &&
        story.html_text.includes("holding the thread lock"),
      "bot 'holding the thread lock' reply",
      90_000
    );
    log(`Bot replied (lock acquired): gid=${firstBotReply.gid}`);

    // The bot's reply proves webhook #1 has the lock and is sleeping. Now
    // fire webhook #2 directly at the webhook URL, signed with the real
    // HMAC secret, so it arrives immediately and races on the same thread
    // ID. It must carry a *new* message ID — the Chat SDK dedupes by
    // message ID BEFORE attempting to acquire the per-thread lock, so
    // reusing the task GID here would be silently skipped as a duplicate.
    //
    // Posting a real Asana comment via the API gives us a unique story
    // GID that the adapter's factory (`client.stories.get(storyGid)`) can
    // resolve successfully. We then fire a signed `story.added` webhook
    // for that story; Asana will eventually send the same event, but our
    // direct POST guarantees it arrives while the lock is still held.
    log(
      "Posting a racing comment via the Asana API (gives us a unique story GID)..."
    );
    const racingComment = (await senderClient.stories.createOnTask(task.gid, {
      html_text:
        "<body>Racing comment posted during the lock-hold window. Expecting the " +
        "Chat SDK to log 'Could not acquire lock on thread' for this event.</body>",
    })) as { gid: string };
    log(`Racing comment created: ${racingComment.gid}`);

    const syntheticPayload = {
      events: [
        {
          user: { gid: sender.gid, resource_type: "user" },
          created_at: new Date().toISOString(),
          action: "added",
          resource: {
            gid: racingComment.gid,
            resource_type: "story",
            resource_subtype: "comment_added",
          },
          parent: {
            gid: task.gid,
            resource_type: "task",
            resource_subtype: "default_task",
          },
        },
      ],
    };
    log(
      `Firing a signed synthetic story.added webhook (mention #2) directly at ` +
        `${outputs.webhookUrl} while the lock is held...`
    );
    await postSyntheticWebhook(
      outputs.webhookUrl,
      webhookSigningSecret,
      syntheticPayload
    );
    log("Synthetic webhook accepted by API Gateway (HTTP 200).");

    log(
      `Polling Lambda CloudWatch Logs (${outputs.logGroupName}) for ` +
        `'${LOCK_WARNING_TEXT}' warning from the second invocation...`
    );
    const warningLine = await pollForLockWarning(
      logsClient,
      outputs.logGroupName,
      testStartTimeMs,
      "Chat SDK 'Could not acquire lock on thread' warning"
    );
    log(`Lock contention warning observed in Lambda logs:\n  ${warningLine}`);

    log(
      "Waiting for the bot's 'Released the thread lock' reply " +
        "(proves mention #1 ran to completion and released the lock)..."
    );
    const releasedReply = await pollForStory(
      senderClient,
      task.gid,
      (story) =>
        story.type === "comment" &&
        story.created_by?.gid === bot.gid &&
        typeof story.html_text === "string" &&
        story.html_text.includes("Released the thread lock"),
      "bot 'Released the thread lock' reply"
    );
    log(`Bot released the lock cleanly: gid=${releasedReply.gid}`);

    log("E2E test passed");
  } finally {
    try {
      log("Cleaning up: completing task...");
      await senderClient.tasks
        .update(task.gid, { completed: true })
        .catch(() => undefined);
    } catch (err) {
      log("Cleanup best-effort error", err);
    }
  }
};

main().catch((err) => {
  console.error("E2E test failed:", err);
  process.exit(1);
});
