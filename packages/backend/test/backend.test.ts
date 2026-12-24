import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as Backend from '../lib/backend-stack';
import { expect, test } from '@jest/globals';

// Set before the stack loads .env, which never overrides existing variables.
const REQUIRED = [
  'SES_FROM_ADDRESS',
  'ANTHROPIC_API_KEY',
  'PEXELS_API_KEY',
  'API_SPORTS_KEY',
];
for (const name of REQUIRED) process.env[name] = 'test-value';

test('SQS Queue Created', () => {
  const app = new cdk.App();
  // WHEN
  const stack = new Backend.BackendStack(app, 'MyTestStack');
  // THEN
  const template = Template.fromStack(stack);

  template.hasResourceProperties('AWS::SQS::Queue', {
    VisibilityTimeout: 300,
  });
});

test('Auth endpoints are rate limited and logout is routed', () => {
  const stack = new Backend.BackendStack(new cdk.App(), 'AuthStack');
  const template = Template.fromStack(stack);

  template.resourceCountIs('AWS::WAFv2::WebACL', 1);
  template.resourceCountIs('AWS::WAFv2::WebACLAssociation', 1);
  template.hasResourceProperties('AWS::ApiGateway::Resource', {
    PathPart: 'logout',
  });
});

test('Synth fails when required config is empty', () => {
  process.env.SES_FROM_ADDRESS = '';
  expect(() => new Backend.BackendStack(new cdk.App(), 'MissingConfigStack'))
    .toThrow('Missing required deploy config: SES_FROM_ADDRESS.');
});
