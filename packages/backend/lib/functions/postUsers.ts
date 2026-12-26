import { withLogging } from '../utils/log';
import { APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { getRequestOrigin, corsHeadersFromOrigin } from '../utils/cors';
import { requireRole } from '../utils/authHelpers';

const client = new DynamoDBClient({});

export interface User {
  email: string;
  firstName: string;
  lastName: string;
  phone?: string;
}

const handle = async (event: {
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
  const auth = await requireRole(event.headers, origin, 'guest');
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

  if (user.email !== auth.subject && auth.role !== 'admin') {
    return {
      statusCode: 403,
      body: 'Forbidden',
      headers: corsHeadersFromOrigin(origin, 'application/json'),
    };
  }

  try {
    // Update rather than replace, so the user's role survives.
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: { PK: { S: 'USER' }, SK: { S: user.email } },
        UpdateExpression:
          'SET firstName = :fn, lastName = :ln, phone = if_not_exists(phone, :ph)',
        ExpressionAttributeValues: {
          ':fn': { S: user.firstName },
          ':ln': { S: user.lastName },
          ':ph': { S: user.phone || 'unknown' },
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

export const handler = withLogging('users.create', handle);
