/**
 * Operator CLI for dead-letter replay (phase 6, acceptance §6):
 *
 *   node dist/replay-cli.js <interactive|notification|bulk> [max]
 *
 * Reads AWS config from the environment (AWS_REGION, AWS_ENDPOINT_URL for LocalStack, and the
 * standard credential vars). Bounded by `max` (default 10). Prints the number of messages moved.
 */
import { createSqsClient } from './client.js';
import { replayDeadLetters } from './replay.js';
import { PRIORITIES, type Priority } from './names.js';

export async function main(argv: readonly string[]): Promise<number> {
  const priority = argv[0] as Priority | undefined;
  if (!priority || !PRIORITIES.includes(priority)) {
    process.stderr.write(`usage: replay-dlq <${PRIORITIES.join('|')}> [max]\n`);
    return 2;
  }
  const max = argv[1] ? Number(argv[1]) : 10;
  if (!Number.isFinite(max) || max <= 0) {
    process.stderr.write('max must be a positive number\n');
    return 2;
  }

  const sqs = createSqsClient({
    region: process.env['AWS_REGION'] ?? 'us-east-1',
    endpoint: process.env['AWS_ENDPOINT_URL'],
    accessKeyId: process.env['AWS_ACCESS_KEY_ID'],
    secretAccessKey: process.env['AWS_SECRET_ACCESS_KEY'],
  });
  const { moved } = await replayDeadLetters(sqs, { priority, max });
  process.stdout.write(`replayed ${moved} message(s) from ${priority} DLQ\n`);
  return 0;
}

// Run when invoked directly (not when imported).
if (process.argv[1] && process.argv[1].endsWith('replay-cli.js')) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      process.stderr.write(`replay failed: ${String(err)}\n`);
      process.exit(1);
    });
}
