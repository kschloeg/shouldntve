import { log, withLogging } from '../utils/log';
import { DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { isAdmin } from '../utils/admins';
import { requireRole } from '../utils/authHelpers';
import { getRequestOrigin, corsHeadersFromOrigin } from '../utils/cors';
import { normalizeEmail } from '../utils/otp';
import { ROLES, isRole } from '../utils/roles';

const client = new DynamoDBClient({});

/** PUT /users/role { "email": "...", "role": "member" } (admins only) */
const handle = async (event: {
  body: string;
  headers?: Record<string, string>;
}) => {
  const origin = getRequestOrigin(event.headers);
  const reply = (statusCode: number, body: string) => ({
    statusCode,
    body,
    headers: corsHeadersFromOrigin(origin),
  });

  const auth = await requireRole(event.headers, origin, 'admin');
  if (!auth.authorized) return auth.response;

  let email: string | null;
  let role: unknown;
  try {
    const body = JSON.parse(event.body);
    email = normalizeEmail(body?.email);
    role = body?.role;
  } catch {
    return reply(400, 'Invalid JSON');
  }
  if (!email || !isRole(role)) {
    return reply(400, `email and role (${ROLES.join(', ')}) are required`);
  }
  if (email === auth.subject) return reply(400, "You can't change your own role");
  if (isAdmin(email)) return reply(400, 'Set by ADMIN_EMAILS');

  try {
    await client.send(
      new UpdateItemCommand({
        TableName: process.env.USERS_TABLE,
        Key: { PK: { S: 'USER' }, SK: { S: email } },
        UpdateExpression: 'SET #r = :role',
        ConditionExpression: 'attribute_exists(PK)',
        ExpressionAttributeNames: { '#r': 'role' },
        ExpressionAttributeValues: { ':role': { S: role } },
      })
    );
  } catch (err) {
    if ((err as Error).name === 'ConditionalCheckFailedException') {
      return reply(404, 'No such user');
    }
    log.error('users.role.failed', 'Failed to set role', { error: err });
    return reply(500, 'Internal server error');
  }
  log.info('users.role.changed', 'Role changed', {
    email,
    role,
    by: auth.subject,
  });
  return reply(200, 'Updated');
};

export const handler = withLogging('users.role', handle);
