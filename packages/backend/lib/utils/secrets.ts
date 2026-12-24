import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from '@aws-sdk/client-secrets-manager';

const secretsClient = new SecretsManagerClient({});
const cache = new Map<string, string>();

/**
 * Load a secret once per Lambda container. Secrets are stored as JSON
 * ({ "<key>": "..." }) or as a plain string. Throws if it can't be loaded, so
 * callers fail closed instead of falling back to a default.
 */
export async function getSecret(
  arn: string | undefined,
  key: string
): Promise<string> {
  if (!arn) throw new Error(`Missing secret ARN for "${key}"`);

  const cached = cache.get(arn);
  if (cached) return cached;

  const res = await secretsClient.send(
    new GetSecretValueCommand({ SecretId: arn })
  );
  let value = res.SecretString;
  try {
    value = JSON.parse(res.SecretString || '')[key] || value;
  } catch {
    // not JSON: use the whole string
  }
  if (!value) throw new Error(`Secret "${key}" is empty`);

  cache.set(arn, value);
  return value;
}
