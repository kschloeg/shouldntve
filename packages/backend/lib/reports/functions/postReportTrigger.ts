import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { log, withLogging } from '../../utils/log';
import { corsHeadersFromOrigin } from '../../utils/cors';
import { requireRole } from '../../utils/authHelpers';

const lambda = new LambdaClient({});

/** POST /reports/send: email the usage and security report now. Admins only. */
const handle = async (
  event: APIGatewayProxyEvent
): Promise<APIGatewayProxyResult> => {
  const origin = process.env.FRONTEND_ORIGIN || '*';
  const reply = (statusCode: number, body: object) => ({
    statusCode,
    headers: corsHeadersFromOrigin(origin, 'application/json'),
    body: JSON.stringify(body),
  });

  const auth = await requireRole(
    event.headers as Record<string, string>,
    origin,
    'admin'
  );
  if (!auth.authorized) return auth.response;

  if (!process.env.REPORT_EMAIL) {
    return reply(400, { error: 'REPORT_EMAIL is not set' });
  }

  try {
    // Reading two weeks of logs can outlast the API's timeout, so don't wait.
    await lambda.send(
      new InvokeCommand({
        FunctionName: process.env.REPORT_LAMBDA_ARN,
        InvocationType: 'Event',
      })
    );
  } catch (error) {
    log.error('report.trigger.failed', 'Could not start the report', { error });
    return reply(500, { error: 'Failed to send the report' });
  }
  return reply(200, { message: 'Report is on its way' });
};

export const handler = withLogging('report.trigger', handle);
