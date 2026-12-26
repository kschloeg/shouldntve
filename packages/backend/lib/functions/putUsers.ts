import { withLogging } from '../utils/log';
import { DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { requireRole } from '../utils/authHelpers';
import {
  getRequestOrigin,
  corsHeadersFromOrigin,
  preflightResponse,
} from '../utils/cors';

const client = new DynamoDBClient({});

const handle = async (event: {
  body: string;
  headers?: Record<string, string>;
  httpMethod?: string;
}) => {
  const tableName = process.env.TABLE_NAME;
  if (!tableName) throw new Error('Missing TABLE_NAME');

  const origin = getRequestOrigin(event?.headers);

  // Handle preflight
  if ((event as any).httpMethod === 'OPTIONS') {
    return preflightResponse(origin);
  }

  let payload: {
    email?: string;
    firstName?: string;
    lastName?: string;
    phone?: string;
  } = {};
  try {
    payload = JSON.parse(event.body);
  } catch (err) {
    return { statusCode: 400, body: 'Invalid JSON' };
  }

  if (!payload.email) return { statusCode: 400, body: 'Missing email' };

  const auth = await requireRole(event.headers, origin, 'guest');
  if (!auth.authorized) return auth.response;
  const { subject } = auth;

  if (subject !== payload.email) return { statusCode: 403, body: 'Forbidden' };

  // perform update
  const attrs: any = {};
  const expr: string[] = [];
  const values: any = {};
  if (payload.firstName) {
    expr.push('firstName = :fn');
    values[':fn'] = { S: payload.firstName };
  }
  if (payload.lastName) {
    expr.push('lastName = :ln');
    values[':ln'] = { S: payload.lastName };
  }
  if (payload.phone) {
    expr.push('phone = :ph');
    values[':ph'] = { S: payload.phone };
  }

  if (expr.length === 0)
    return { statusCode: 400, body: 'No updates provided' };

  const updateExpr = 'SET ' + expr.join(', ');

  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: { PK: { S: 'USER' }, SK: { S: payload.email } },
        UpdateExpression: updateExpr,
        ExpressionAttributeValues: values,
      })
    );
    return {
      statusCode: 200,
      body: 'Updated',
      headers: corsHeadersFromOrigin(origin),
    };
  } catch (err) {
    console.error('updateUser error', err);
    return { statusCode: 500, body: 'Internal server error' };
  }
};

export const handler = withLogging('users.update', handle);
