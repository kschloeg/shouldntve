/**
 * Writes one UTC month of the backend's JSON log lines, oldest first, to
 * log-exports/<stage>-<month>.jsonl. Read-only against AWS.
 *
 *   npm run logs:export -- 2027-01 [dev]
 */
import { execFileSync } from 'child_process';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';

const STAGES = {
  prod: { region: 'us-east-1', prefix: '/aws/lambda/BackendStack-' },
  dev: { region: 'us-west-2', prefix: '/aws/lambda/BackendDevStack-' },
};

/** Start (inclusive) and end (exclusive) of a month, in epoch milliseconds. */
export function monthRange(month: string) {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!match) throw new Error('Give the month as YYYY-MM, e.g. 2027-01');
  const [year, number] = [Number(match[1]), Number(match[2])];
  return {
    start: Date.UTC(year, number - 1, 1),
    end: Date.UTC(year, number, 1),
  };
}

function aws(region: string, args: string[]) {
  const out = execFileSync(
    'aws',
    [...args, '--region', region, '--output', 'json', '--no-cli-pager'],
    { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 }
  );
  return JSON.parse(out);
}

export function exportLogs(month: string, stage: keyof typeof STAGES) {
  const { region, prefix } = STAGES[stage];
  const { start, end } = monthRange(month);
  const groups: string[] = aws(region, [
    'logs',
    'describe-log-groups',
    '--log-group-name-prefix',
    prefix,
  ]).logGroups.map((g: { logGroupName: string }) => g.logGroupName);
  if (groups.length === 0) throw new Error(`No log groups start with ${prefix}`);

  const events: { timestamp: number; message: string }[] = [];
  for (const group of groups) {
    const found = aws(region, [
      'logs',
      'filter-log-events',
      '--log-group-name',
      group,
      '--start-time',
      String(start),
      '--end-time',
      String(end - 1),
      // Only our JSON lines, not Lambda's own START and REPORT lines.
      '--filter-pattern',
      '{ $.event = "*" }',
    ]).events;
    for (const event of found) events.push(event);
  }
  events.sort((a, b) => a.timestamp - b.timestamp);

  const dir = join(__dirname, '../../..', 'log-exports');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${stage}-${month}.jsonl`);
  writeFileSync(file, events.map((e) => e.message.trim() + '\n').join(''));
  return { file, lines: events.length };
}

if (require.main === module) {
  const [month, stage = 'prod'] = process.argv.slice(2);
  if (stage !== 'prod' && stage !== 'dev') {
    throw new Error('Stage must be prod or dev');
  }
  const { file, lines } = exportLogs(month ?? '', stage);
  console.log(`Wrote ${lines} lines to ${file}`);
}
