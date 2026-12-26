import { withLogging } from '../../utils/log';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { PredictionStore } from '../services/predictionStore';
import { PredictionComparer } from '../services/predictionComparer';
import { corsHeadersFromOrigin, getRequestOrigin } from '../../utils/cors';
import { requireRole } from '../../utils/authHelpers';
import { claimQuota } from '../../utils/quota';
import { canManage } from '../../utils/access';

/**
 * POST /psychic/{predictionId}/test
 *
 * Tests a prediction against the pictures without saving to database.
 * Used for the edit/test page.
 *
 * Request body:
 * {
 *   "predictionText": "I see a blue ocean with waves..."
 * }
 */
const VERSION = '1.0.3'; // Increment this with each deploy

const handle = async (
  event: APIGatewayProxyEvent
): Promise<APIGatewayProxyResult> => {
  console.log(`[postPsychicTest v${VERSION}] Starting request`);

  const origin = getRequestOrigin(event.headers as Record<string, string>);

  const auth = await requireRole(event.headers as Record<string, string>, origin, 'member');
  if (!auth.authorized) return auth.response;

  try {
    const predictionId = event.pathParameters?.predictionId;
    if (!predictionId) {
      return {
        statusCode: 400,
        headers: corsHeadersFromOrigin(origin, 'application/json'),
        body: JSON.stringify({ error: 'predictionId is required' }),
      };
    }

    if (!event.body) {
      return {
        statusCode: 400,
        headers: corsHeadersFromOrigin(origin, 'application/json'),
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const request = JSON.parse(event.body);

    if (
      typeof request.predictionText !== 'string' ||
      !request.predictionText ||
      request.predictionText.length > 2000
    ) {
      return {
        statusCode: 400,
        headers: corsHeadersFromOrigin(origin, 'application/json'),
        body: JSON.stringify({ error: 'predictionText is required (2000 characters at most)' }),
      };
    }

    // Get the prediction from the database
    const store = new PredictionStore(process.env.TABLE_NAME || '');
    const prediction = await store.getPrediction(predictionId);

    if (!prediction) {
      return {
        statusCode: 404,
        headers: corsHeadersFromOrigin(origin, 'application/json'),
        body: JSON.stringify({ error: 'Prediction not found' }),
      };
    }

    if (!canManage(auth, prediction)) {
      return {
        statusCode: 403,
        headers: corsHeadersFromOrigin(origin, 'application/json'),
        body: JSON.stringify({ error: 'Only the creator can test this prediction' }),
      };
    }

    if (!(await claimQuota(process.env.TABLE_NAME || '', auth, 'ai'))) {
      return {
        statusCode: 429,
        headers: corsHeadersFromOrigin(origin, 'application/json'),
        body: JSON.stringify({ error: 'Daily limit reached, try again tomorrow' }),
      };
    }

    // Compare the prediction with the pictures
    console.log('[postPsychicTest] Creating PredictionComparer...');
    const comparer = new PredictionComparer();

    console.log('[postPsychicTest] Calling comparePrediction...');
    const comparisonResult = await comparer.comparePrediction(
      request.predictionText,
      prediction.picture1,
      prediction.picture2
    );

    console.log('[postPsychicTest] Comparison result:', JSON.stringify(comparisonResult, null, 2));

    // Return the comparison result directly (don't save to database)
    return {
      statusCode: 200,
      headers: corsHeadersFromOrigin(origin, 'application/json'),
      body: JSON.stringify(comparisonResult),
    };
  } catch (error) {
    console.error('Error testing psychic prediction:', error);
    return {
      statusCode: 500,
      headers: corsHeadersFromOrigin(origin, 'application/json'),
      body: JSON.stringify({
        error: 'Failed to test prediction',
        details: error instanceof Error ? error.message : 'Unknown error',
      }),
    };
  }
};

export const handler = withLogging('psychic.test', handle);
