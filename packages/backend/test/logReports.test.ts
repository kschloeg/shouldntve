import { expect, jest, test } from '@jest/globals';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { setLogUser, sink, log, withLogging } from '../lib/utils/log';
import { monthRange } from '../scripts/exportLogs';

test('lines say when, from where and who', async () => {
  const lines: any[] = [];
  sink.write = (line) => void lines.push(JSON.parse(line));
  const handler = withLogging('demo', async (_event: unknown) => {
    setLogUser('a@example.com');
    log.info('demo.step', 'Did a thing');
    return { statusCode: 200 };
  });
  const identity = { sourceIp: '203.0.113.9', userAgent: 'Browser' };

  await handler({ requestContext: { identity } });
  await handler({});

  expect(lines[1]).toMatchObject({
    time: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
    ip: '203.0.113.9',
    userAgent: 'Browser',
    user: 'a@example.com',
  });
  // Nothing carries over to the next request.
  expect(lines[3].event).toBe('demo.start');
  expect(lines[3].ip).toBeUndefined();
  expect(lines[3].user).toBeUndefined();
});

test('request headers are logged, but never the cookie', async () => {
  const lines: any[] = [];
  sink.write = (line) => void lines.push(JSON.parse(line));
  await withLogging('demo', async (_event: unknown) => ({}))({
    headers: {
      Cookie: 'auth_token=secret-token',
      Authorization: 'Bearer secret-token',
      Origin: 'https://evil.example',
      'CloudFront-Viewer-Country': 'US',
      Referer: 'x'.repeat(2000),
    },
  });

  expect(lines[0].hasLoginCookie).toBe(true);
  expect(lines[0].headers).toEqual({
    origin: 'https://evil.example',
    'cloudfront-viewer-country': 'US',
    referer: 'x'.repeat(500),
  });
  expect(JSON.stringify(lines)).not.toContain('secret-token');
});

test('a month runs from its first moment to the next one', () => {
  expect(monthRange('2026-12')).toEqual({
    start: Date.UTC(2026, 11, 1),
    end: Date.UTC(2027, 0, 1),
  });
  expect(() => monthRange('2026-13')).toThrow('YYYY-MM');
});

test('every Lambda keeps its logs for thirteen months', () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  Object.assign(process.env, {
    SES_FROM_ADDRESS: 'a@example.com',
    ANTHROPIC_API_KEY: 'x',
    PEXELS_API_KEY: 'x',
    API_SPORTS_KEY: 'x',
  });
  const { BackendStack } = require('../lib/backend-stack');
  const template = Template.fromStack(
    new BackendStack(new cdk.App(), 'RetentionStack')
  );
  const kept = Object.values<any>(
    template.findResources('Custom::LogRetention')
  );
  expect(kept.length).toBeGreaterThanOrEqual(18);
  for (const resource of kept) {
    expect(resource.Properties.RetentionInDays).toBe(400);
  }
});
