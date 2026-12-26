import { withLogging } from '../../utils/log';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { CreatePredictionRequest, PredictionResponse } from '../types/psychic';
import { PictureApiClient } from '../services/pictureApiClient';
import { PredictionStore } from '../services/predictionStore';
import { corsHeadersFromOrigin, getRequestOrigin } from '../../utils/cors';
import { requireRole } from '../../utils/authHelpers';
import { claimQuota } from '../../utils/quota';

/**
 * POST /psychic/create
 *
 * Creates a new psychic prediction session by:
 * 1. Fetching two dissimilar random pictures
 * 2. Assigning picture1 to team1 and picture2 to team2
 * 3. Storing the prediction in the database
 *
 * Request body:
 * {
 *   "team1": "Team A",
 *   "team2": "Team B"
 * }
 */
const handle = async (
  event: APIGatewayProxyEvent
): Promise<APIGatewayProxyResult> => {
  console.log('Creating psychic prediction');

  const origin = getRequestOrigin(event.headers as Record<string, string>);

  const auth = await requireRole(event.headers as Record<string, string>, origin, 'member');
  if (!auth.authorized) return auth.response;

  try {
    if (!event.body) {
      return {
        statusCode: 400,
        headers: corsHeadersFromOrigin(origin, 'application/json'),
        body: JSON.stringify({ error: 'Request body is required' }),
      };
    }

    const request: CreatePredictionRequest = JSON.parse(event.body);

    const validTeam = (name: unknown) =>
      typeof name === 'string' && name.length > 0 && name.length <= 100;
    if (!validTeam(request.team1) || !validTeam(request.team2)) {
      return {
        statusCode: 400,
        headers: corsHeadersFromOrigin(origin, 'application/json'),
        body: JSON.stringify({ error: 'team1 and team2 are required (100 characters at most)' }),
      };
    }

    if (!(await claimQuota(process.env.TABLE_NAME || '', auth, 'create'))) {
      return {
        statusCode: 429,
        headers: corsHeadersFromOrigin(origin, 'application/json'),
        body: JSON.stringify({ error: 'Daily limit reached, try again tomorrow' }),
      };
    }

    // Fetch two dissimilar pictures
    const pictureClient = new PictureApiClient();

    // TODO: Track used pictures to avoid reuse
    const usedPictureIds = new Set<string>();

    const [picture1, picture2] = await pictureClient.fetchTwoDissimilarPictures(
      usedPictureIds
    );

    // Assign picture1 to team1, picture2 to team2
    const team1PictureId = picture1.id;

    // Store the prediction
    const store = new PredictionStore(process.env.TABLE_NAME || '');
    const prediction = await store.createPrediction({
      team1: request.team1,
      team2: request.team2,
      picture1,
      picture2,
      team1PictureId,
      createdBy: auth.subject,
    });

    // Remove picture data to prevent psychic from seeing pictures
    const {
      picture1: _pic1,
      picture2: _pic2,
      team1PictureId: _id,
      createdBy: _by,
      ...predictionWithoutPictures
    } = prediction;

    const response: PredictionResponse = {
      prediction: { ...predictionWithoutPictures, canManage: true } as any,
    };

    return {
      statusCode: 200,
      headers: corsHeadersFromOrigin(origin, 'application/json'),
      body: JSON.stringify(response),
    };
  } catch (error) {
    console.error('Error creating psychic prediction:', error);
    return {
      statusCode: 500,
      headers: corsHeadersFromOrigin(origin, 'application/json'),
      body: JSON.stringify({
        error: 'Failed to create prediction',
        details: error instanceof Error ? error.message : 'Unknown error',
      }),
    };
  }
};

export const handler = withLogging('psychic.create', handle);
