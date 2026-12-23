import { describe, it, expect } from 'vitest';
import {
  ReceiveMessageCommand,
  SendMessageCommand,
  DeleteMessageCommand,
  GetQueueUrlCommand,
} from '@aws-sdk/client-sqs';
import { replayDeadLetters, type ReplaySqs } from '../src/replay.js';

interface FakeMessage {
  MessageId: string;
  Body: string;
  ReceiptHandle: string;
}

/**
 * An in-memory SQS over the four commands replay uses. Named queues each hold a FIFO-ish array;
 * receive hands out up to N and hides them behind the returned receipt until deleted (good enough
 * to exercise the send-before-delete move).
 */
function createFakeSqs(dlq: string[]): {
  sqs: ReplaySqs;
  source: () => string[];
  remainingDlq: () => number;
} {
  const queues: Record<string, FakeMessage[]> = {
    'ghsp-notification': [],
    'ghsp-notification-dlq': dlq.map((Body, i) => ({
      MessageId: `m${i}`,
      Body,
      ReceiptHandle: `r${i}`,
    })),
  };
  const inflight = new Map<string, FakeMessage>();

  const sqs: ReplaySqs = {
    send: (command) => {
      if (command instanceof GetQueueUrlCommand) {
        const name = command.input.QueueName as string;
        return Promise.resolve({ QueueUrl: `http://local/${name}` });
      }
      if (command instanceof ReceiveMessageCommand) {
        const name = (command.input.QueueUrl as string).replace('http://local/', '');
        const n = command.input.MaxNumberOfMessages ?? 1;
        const q = queues[name] ?? [];
        const taken = q.splice(0, n);
        for (const m of taken) inflight.set(m.ReceiptHandle, m);
        return Promise.resolve({ Messages: taken });
      }
      if (command instanceof SendMessageCommand) {
        const name = (command.input.QueueUrl as string).replace('http://local/', '');
        (queues[name] ??= []).push({
          MessageId: `s${(queues[name]?.length ?? 0) + 1}`,
          Body: command.input.MessageBody as string,
          ReceiptHandle: `x`,
        });
        return Promise.resolve({});
      }
      if (command instanceof DeleteMessageCommand) {
        inflight.delete(command.input.ReceiptHandle as string);
        return Promise.resolve({});
      }
      throw new Error('unexpected command');
    },
  };

  return {
    sqs,
    source: () => (queues['ghsp-notification'] ?? []).map((m) => m.Body),
    remainingDlq: () => (queues['ghsp-notification-dlq']?.length ?? 0) + inflight.size,
  };
}

describe('replayDeadLetters', () => {
  it('moves all DLQ messages back to the source when under max', async () => {
    const fake = createFakeSqs(['a', 'b', 'c']);
    const res = await replayDeadLetters(fake.sqs, { priority: 'notification', max: 100 });
    expect(res.moved).toBe(3);
    expect(fake.source().sort()).toEqual(['a', 'b', 'c']);
    expect(fake.remainingDlq()).toBe(0);
  });

  it('respects the max bound and leaves the rest', async () => {
    const fake = createFakeSqs(['a', 'b', 'c', 'd', 'e']);
    const res = await replayDeadLetters(fake.sqs, { priority: 'notification', max: 2 });
    expect(res.moved).toBe(2);
    expect(fake.source()).toHaveLength(2);
    expect(fake.remainingDlq()).toBe(3);
  });

  it('is a no-op on an empty DLQ', async () => {
    const fake = createFakeSqs([]);
    const res = await replayDeadLetters(fake.sqs, { priority: 'notification', max: 10 });
    expect(res.moved).toBe(0);
    expect(fake.source()).toEqual([]);
  });

  it('handles more messages than one receive batch (>10)', async () => {
    const many = Array.from({ length: 23 }, (_, i) => `m${i}`);
    const fake = createFakeSqs(many);
    const res = await replayDeadLetters(fake.sqs, { priority: 'notification', max: 100 });
    expect(res.moved).toBe(23);
    expect(fake.source()).toHaveLength(23);
  });
});
