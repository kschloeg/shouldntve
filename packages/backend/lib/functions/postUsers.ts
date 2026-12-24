import { APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { getRequestOrigin, corsHeadersFromOrigin } from '../utils/cors';
import { requireAuth } from '../utils/authHelpers';
import { isAdmin } from '../utils/admins';

const client = new DynamoDBClient({});

export interface User {
  email: string;
  firstName: string;
  lastName: string;
  phone?: string;
}

export const handler = async (event: {
  body: string;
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

  const origin = getRequestOrigin(event.headers);
  const auth = await requireAuth(event.headers, origin);
  if (!auth.authorized) return auth.response;

  let user: User = {
    email: '',
    firstName: '',
    lastName: '',
  };

  try {
    const { email, firstName, lastName } = JSON.parse(event.body) as User;
    user.email = email.trim().toLowerCase();
    user.firstName = firstName.trim();
    user.lastName = lastName.trim();
  } catch (error) {
    console.error(error);
    return {
      statusCode: 400,
      body: 'Invalid JSON',
    };
  }

  if (!user.email || !user.firstName || !user.lastName) {
    return {
      statusCode: 400,
      body: 'Missing parameters',
    };
  }

  if (user.email !== auth.subject && !isAdmin(auth.subject)) {
    return {
      statusCode: 403,
      body: 'Forbidden',
      headers: corsHeadersFromOrigin(origin, 'application/json'),
    };
  }

  try {
    await client.send(
      new PutItemCommand({
        TableName: tableName,
        Item: {
          PK: { S: 'USER' },
          SK: { S: user.email },
          firstName: { S: user.firstName },
          lastName: { S: user.lastName },
          phone: { S: user.phone || 'unknown' },
        },
      })
    );

    return {
      statusCode: 200,
      body: 'User created',
      headers: corsHeadersFromOrigin(origin, 'application/json'),
    };
  } catch (error) {
    console.error(error);
    return {
      statusCode: 500,
      body: `Internal server error: ${error}`,
    };
  }
};
