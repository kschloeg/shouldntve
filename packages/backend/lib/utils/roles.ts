import {
  DynamoDBClient,
  GetItemCommand,
  QueryCommand,
} from '@aws-sdk/client-dynamodb';
import { adminEmails, isAdmin } from './admins';

/**
 * blocked: nothing. guest (every new sign-up): their own profile.
 * member: Psychic and Polymarket. admin: everything.
 */
export const ROLES = ['blocked', 'guest', 'member', 'admin'] as const;
export type Role = (typeof ROLES)[number];

const ddb = new DynamoDBClient({});

export const isRole = (value: unknown): value is Role =>
  ROLES.includes(value as Role);

export const atLeast = (role: Role, minimum: Role) =>
  ROLES.indexOf(role) >= ROLES.indexOf(minimum);

/** The role to show or enforce, given what is stored on the user's record. */
export function effectiveRole(email: string, stored?: string): Role {
  // ADMIN_EMAILS can't be demoted from the app, so you can't lock yourself out.
  if (isAdmin(email)) return 'admin';
  return isRole(stored) ? stored : 'guest';
}

/** Read on every request, so a role change applies immediately. */
export async function getRole(email: string): Promise<Role> {
  if (isAdmin(email)) return 'admin';
  const res = await ddb.send(
    new GetItemCommand({
      TableName: process.env.USERS_TABLE,
      Key: { PK: { S: 'USER' }, SK: { S: email } },
      ConsistentRead: true,
    })
  );
  return effectiveRole(email, res.Item?.role?.S);
}

/** Everyone who is an admin now: ADMIN_EMAILS and those appointed in the app. */
export async function listAdmins(): Promise<string[]> {
  const admins = new Set(adminEmails());
  let startKey: QueryCommand['input']['ExclusiveStartKey'];
  do {
    const page = await ddb.send(
      new QueryCommand({
        TableName: process.env.USERS_TABLE,
        KeyConditionExpression: 'PK = :pk',
        FilterExpression: '#role = :admin',
        ExpressionAttributeNames: { '#role': 'role' },
        ExpressionAttributeValues: {
          ':pk': { S: 'USER' },
          ':admin': { S: 'admin' },
        },
        ExclusiveStartKey: startKey,
      })
    );
    for (const item of page.Items ?? []) {
      if (item.SK?.S) admins.add(item.SK.S.toLowerCase());
    }
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return [...admins];
}
