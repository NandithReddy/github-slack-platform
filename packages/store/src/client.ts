import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { KMSClient } from '@aws-sdk/client-kms';

/**
 * AWS client factories. Honor `AWS_ENDPOINT_URL` so the same code targets LocalStack locally
 * (ADR 0001) and real AWS in production.
 */
export interface AwsClientOptions {
  region: string;
  endpoint?: string | undefined;
  accessKeyId?: string | undefined;
  secretAccessKey?: string | undefined;
}

function credentials(o: AwsClientOptions) {
  if (o.accessKeyId && o.secretAccessKey) {
    return { accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey };
  }
  return undefined;
}

export function createDynamoClient(o: AwsClientOptions): DynamoDBClient {
  const creds = credentials(o);
  return new DynamoDBClient({
    region: o.region,
    ...(o.endpoint ? { endpoint: o.endpoint } : {}),
    ...(creds ? { credentials: creds } : {}),
  });
}

export function createS3Client(o: AwsClientOptions): S3Client {
  const creds = credentials(o);
  return new S3Client({
    region: o.region,
    // Path-style addressing is required for LocalStack's S3.
    ...(o.endpoint ? { endpoint: o.endpoint, forcePathStyle: true } : {}),
    ...(creds ? { credentials: creds } : {}),
  });
}

export function createKmsClient(o: AwsClientOptions): KMSClient {
  const creds = credentials(o);
  return new KMSClient({
    region: o.region,
    ...(o.endpoint ? { endpoint: o.endpoint } : {}),
    ...(creds ? { credentials: creds } : {}),
  });
}
