import { DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb';
import { isAdmin } from './admins';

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
