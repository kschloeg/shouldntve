import { APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient, QueryCommand } from '@aws-sdk/client-dynamodb';
import { getRequestOrigin, corsHeadersFromOrigin } from '../utils/cors';
import { requireAuth } from '../utils/authHelpers';
import { isAdmin } from '../utils/admins';

const client = new DynamoDBClient({});

export const handler = async (event?: {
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

  const auth = await requireAuth(event?.headers, origin);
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
        ...(!isAdmin(auth.subject) && {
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
  }));

  return {
    statusCode: 200,
    body: JSON.stringify(results),
    headers: corsHeadersFromOrigin(origin, 'application/json'),
  };
};
