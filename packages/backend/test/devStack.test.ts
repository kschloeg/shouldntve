import { beforeAll, expect, jest, test } from '@jest/globals';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as dotenv from 'dotenv';

jest.mock('dotenv', () => ({ config: jest.fn() }));

let dev: Template;

beforeAll(() => {
  // Only the sender is required in dev.
  process.env.SES_FROM_ADDRESS = 'dev@example.com';
  for (const name of [
    'ANTHROPIC_API_KEY',
    'PEXELS_API_KEY',
    'API_SPORTS_KEY',
    'FRONTEND_ORIGIN',
  ]) {
    delete process.env[name];
  }
  const { BackendStack } = require('../lib/backend-stack');
  dev = Template.fromStack(
    new BackendStack(new cdk.App(), 'DevTestStack', { stage: 'dev' })
  );
});

test('dev reads its own settings file', () => {
  expect(dotenv.config).toHaveBeenCalledTimes(1);
  expect(dotenv.config).toHaveBeenCalledWith({
    path: expect.stringMatching(/\.env\.development$/),
  });
});

test('dev has no firewall', () => {
  dev.resourceCountIs('AWS::WAFv2::WebACL', 0);
  dev.resourceCountIs('AWS::WAFv2::WebACLAssociation', 0);
});

test('every dev endpoint accepts the local frontend', () => {
  const origins = Object.values<any>(
    dev.findResources('AWS::Lambda::Function')
  )
    .map((fn) => fn.Properties.Environment?.Variables)
    .filter((env) => env?.JWT_SECRET_ARN || env?.FRONTEND_ORIGIN)
    .map((env) => env.FRONTEND_ORIGIN);

  expect(origins.length).toBeGreaterThan(10);
  expect(new Set(origins)).toEqual(new Set(['http://localhost:5173']));
});

test('production still requires every key', () => {
  const { BackendStack } = require('../lib/backend-stack');
  expect(() => new BackendStack(new cdk.App(), 'ProdTestStack')).toThrow(
    'ANTHROPIC_API_KEY, PEXELS_API_KEY, API_SPORTS_KEY'
  );
});
