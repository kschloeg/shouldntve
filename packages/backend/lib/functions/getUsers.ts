import { withLogging } from '../utils/log';
import { APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient, QueryCommand } from '@aws-sdk/client-dynamodb';
import { getRequestOrigin, corsHeadersFromOrigin } from '../utils/cors';
import { requireRole } from '../utils/authHelpers';
import { effectiveRole } from '../utils/roles';
import { isAdmin } from '../utils/admins';

const client = new DynamoDBClient({});

const handle = async (event?: {
  headers?: Record<string, string>;
}): Promise<{
  statusCode: number;
  body: string;
  headers?: APIGatewayProxyResult['headers'];
}> => {
  const tableName = process.env.TABLE_NAME;

  if (!tableName) {
    throw new Error('Missing TABLE_NAME');
  }

  const origin = getRequestOrigin(event?.headers);

  const auth = await requireRole(event?.headers, origin, 'guest');
  if (!auth.authorized) return auth.response;

  const { Items } = await client.send(
    new QueryCommand({
      TableName: tableName,
      KeyConditions: {
        PK: {
          ComparisonOperator: 'EQ',
          AttributeValueList: [{ S: 'USER' }],
        },
        // Non-admins can only read their own record.
        ...(auth.role !== 'admin' && {
          SK: {
            ComparisonOperator: 'EQ',
            AttributeValueList: [{ S: auth.subject }],
          },
        }),
      },
    })
  );

  const results = (Items || []).map((item) => ({
    email: item.SK?.S ?? '',
    firstName: item.firstName?.S ?? '',
    lastName: item.lastName?.S ?? '',
    phone: item.phone?.S ?? '',
    role: effectiveRole(item.SK?.S ?? '', item.role?.S),
    // Roles fixed by ADMIN_EMAILS, and your own, can't be changed here.
    roleLocked: isAdmin(item.SK?.S ?? '') || item.SK?.S === auth.subject,
  }));

  return {
    statusCode: 200,
    body: JSON.stringify(results),
    headers: corsHeadersFromOrigin(origin, 'application/json'),
  };
};

export const handler = withLogging('users.list', handle);
