import { DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { Role } from './roles';

const ddb = new DynamoDBClient({});

/** 'ai' is a Claude call; 'create' is a new prediction (two Pexels searches). */
export type QuotaAction = 'ai' | 'create';

const limit = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};

async function count(tableName: string, sk: string, max: number) {
  const now = Math.floor(Date.now() / 1000);
  const day = new Date(now * 1000).toISOString().slice(0, 10);
  try {
    await ddb.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: { PK: { S: `QUOTA#${day}` }, SK: { S: sk } },
        UpdateExpression: 'ADD #u :one SET #e = :exp',
        ConditionExpression: 'attribute_not_exists(#u) OR #u < :max',
        ExpressionAttributeNames: { '#u': 'used', '#e': 'expiresAt' },
        ExpressionAttributeValues: {
          ':one': { N: '1' },
          ':max': { N: String(max) },
          ':exp': { N: String(now + 2 * 86400) },
        },
      })
    );
    return true;
  } catch (err) {
    if ((err as Error).name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/**
 * Claim one use of a daily (UTC) allowance: per user, then across all users.
 * Returns false when either is spent. Admins aren't limited.
 */
export async function claimQuota(
  tableName: string,
  { subject, role }: { subject: string; role: Role },
  action: QuotaAction
): Promise<boolean> {
  if (role === 'admin') return true;
  return (
    (await count(
      tableName,
      `${action}#USER#${subject}`,
      limit('PSYCHIC_DAILY_LIMIT_PER_USER', 20)
    )) &&
    (await count(
      tableName,
      `${action}#TOTAL`,
      limit('PSYCHIC_DAILY_LIMIT_TOTAL', 200)
    ))
  );
}
