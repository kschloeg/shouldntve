import { withLogging } from '../../utils/log';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { PredictionResponse } from '../types/psychic';
import { PredictionStore } from '../services/predictionStore';
import { corsHeadersFromOrigin, getRequestOrigin } from '../../utils/cors';
import { requireRole } from '../../utils/authHelpers';
import { canManage } from '../../utils/access';

/**
 * GET /psychic/{predictionId}
 *
 * Retrieves a prediction by ID. Anyone signed in who has the ID (the shared
 * link) can read it, but only its creator can see the hidden pictures.
 */
const handle = async (
  event: APIGatewayProxyEvent
): Promise<APIGatewayProxyResult> => {
  console.log('Getting psychic prediction');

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

    const store = new PredictionStore(process.env.TABLE_NAME || '');
    const prediction = await store.getPrediction(predictionId);

    if (!prediction) {
      return {
        statusCode: 404,
        headers: corsHeadersFromOrigin(origin, 'application/json'),
        body: JSON.stringify({ error: 'Prediction not found' }),
      };
    }

    const manager = canManage(auth, prediction);
    const { picture1, picture2, team1PictureId, createdBy, ...safe } =
      prediction;

    let view: object = safe;
    if (prediction.status === 'revealed') {
      // After reveal, only return the revealed picture
      const revealedPicture =
        prediction.revealedPictureId === picture1.id ? picture1 : picture2;
      view = { ...safe, team1PictureId, revealedPicture };
    } else if (
      manager &&
      event.queryStringParameters?.includePictures === 'true'
    ) {
      // Only the creator can peek: anyone else with the link stays blind.
      view = { ...safe, picture1, picture2, team1PictureId };
    }

    const response: PredictionResponse = {
      prediction: { ...view, canManage: manager } as any,
    };

    return {
      statusCode: 200,
      headers: corsHeadersFromOrigin(origin, 'application/json'),
      body: JSON.stringify(response),
    };
  } catch (error) {
    console.error('Error getting psychic prediction:', error);
    return {
      statusCode: 500,
      headers: corsHeadersFromOrigin(origin, 'application/json'),
      body: JSON.stringify({
        error: 'Failed to get prediction',
        details: error instanceof Error ? error.message : 'Unknown error',
      }),
    };
  }
};

export const handler = withLogging('psychic.get', handle);
