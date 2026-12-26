import {
  CloudWatchLogsClient,
  FilterLogEventsCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import { SESClient, SendEmailCommand } from '@aws-sdk/client-ses';
import { log, withLogging } from '../../utils/log';
import { analyze, createSample } from '../utils/reportAnalysis';
import { createStats } from '../utils/reportStats';

const logs = new CloudWatchLogsClient({});
const ses = new SESClient({});

export const REPORT_DAYS = 14;

async function addGroup(
  logGroupName: string,
  startTime: number,
  endTime: number,
  add: (line: unknown) => void
) {
  let nextToken: string | undefined;
  do {
    const page = await logs.send(
      new FilterLogEventsCommand({
        logGroupName,
        startTime,
        endTime,
        // Only our JSON lines, not Lambda's own START and REPORT lines.
        filterPattern: '{ $.event = "*" }',
        nextToken,
      })
    );
    for (const event of page.events ?? []) {
      try {
        add(JSON.parse(event.message ?? ''));
      } catch {
        // A line cut short by the size limit isn't worth failing over.
      }
    }
    nextToken = page.nextToken;
  } while (nextToken);
}

/** Runs on a schedule, or on demand from the Users page. */
const handle = async () => {
  const to = (process.env.REPORT_EMAIL || '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);
  if (to.length === 0) {
    log.warn('report.send.skipped', 'REPORT_EMAIL is not set');
    return;
  }

  const end = Date.now();
  const start = end - REPORT_DAYS * 86400 * 1000;
  const stats = createStats();
  // Off unless a model is named.
  const model = process.env.REPORT_LLM_MODEL?.trim();
  const sample = model ? createSample() : undefined;
  const add = (line: unknown) => {
    stats.add(line as Parameters<typeof stats.add>[0]);
    sample?.add(line);
  };
  const groups = (process.env.REPORT_LOG_GROUPS || '').split(',');
  for (const group of groups) {
    try {
      await addGroup(group, start, end, add);
    } catch (err) {
      // A function that has never run may have no log group.
      if ((err as Error).name !== 'ResourceNotFoundException') throw err;
    }
  }

  const from = new Date(start);
  let body = stats.render(from, new Date(end));
  if (model && sample) {
    body += `\n\n${await analyze(model, body, sample)}`;
  }
  const sent = await ses.send(
    new SendEmailCommand({
      Source: process.env.SES_FROM_ADDRESS,
      Destination: { ToAddresses: to },
      Message: {
        Subject: {
          Data: `shouldntve report: last ${REPORT_DAYS} days`,
        },
        // Plain text only: the report quotes text that strangers typed.
        Body: { Text: { Data: body } },
      },
    })
  );
  log.info('report.send.sent', 'Report emailed', {
    messageId: sent.MessageId,
  });
};

export const handler = withLogging('report.send', handle);
