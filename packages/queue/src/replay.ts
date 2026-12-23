import {
  ReceiveMessageCommand,
  SendMessageCommand,
  DeleteMessageCommand,
  GetQueueUrlCommand,
  type Message,
} from '@aws-sdk/client-sqs';
import { queueNameFor, deadLetterNameFor, type Priority } from './names.js';

/**
 * Dead-letter replay (phase 6, acceptance §6). An operator tool that moves messages from a
 * priority's DLQ back onto its source queue for poison-message recovery — bounded by `max` so a
 * single run cannot loop forever on a message that keeps failing.
 */

/** Minimal structural SQS surface: a real `SQSClient` satisfies this. */
export interface ReplaySqs {
  send(
    command: GetQueueUrlCommand | ReceiveMessageCommand | SendMessageCommand | DeleteMessageCommand,
  ): Promise<unknown>;
}

export interface ReplayOptions {
  priority: Priority;
  /** Upper bound on messages moved in this run. */
  max: number;
}

export interface ReplayResult {
  moved: number;
}

async function queueUrl(sqs: ReplaySqs, name: string): Promise<string> {
  const res = (await sqs.send(new GetQueueUrlCommand({ QueueName: name }))) as {
    QueueUrl?: string;
  };
  if (!res.QueueUrl) throw new Error(`queue not found: ${name}`);
  return res.QueueUrl;
}

/**
 * Move up to `max` messages from the priority's DLQ back to its source queue. Each message is
 * re-sent to the source and then deleted from the DLQ (send-before-delete, so a crash mid-move
 * re-delivers rather than loses — at-least-once, consistent with S1-3). Stops at `max` or when the
 * DLQ drains.
 */
export async function replayDeadLetters(
  sqs: ReplaySqs,
  { priority, max }: ReplayOptions,
): Promise<ReplayResult> {
  const sourceUrl = await queueUrl(sqs, queueNameFor(priority));
  const dlqUrl = await queueUrl(sqs, deadLetterNameFor(priority));

  let moved = 0;
  while (moved < max) {
    const batch = Math.min(10, max - moved);
    const received = (await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: dlqUrl,
        MaxNumberOfMessages: batch,
        WaitTimeSeconds: 0,
        VisibilityTimeout: 30,
      }),
    )) as { Messages?: Message[] };

    const messages = received.Messages ?? [];
    if (messages.length === 0) break;

    for (const m of messages) {
      if (moved >= max) break;
      if (m.Body === undefined || m.ReceiptHandle === undefined) continue;
      await sqs.send(new SendMessageCommand({ QueueUrl: sourceUrl, MessageBody: m.Body }));
      await sqs.send(
        new DeleteMessageCommand({ QueueUrl: dlqUrl, ReceiptHandle: m.ReceiptHandle }),
      );
      moved += 1;
    }
  }

  return { moved };
}
