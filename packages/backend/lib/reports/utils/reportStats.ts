/** Turns the backend's JSON log lines into a plain-text summary. */

type Counts = Map<string, number>;

const bump = (counts: Counts, key: unknown) => {
  const name = clean(key);
  counts.set(name, (counts.get(name) ?? 0) + 1);
};

// Much of this text is chosen by strangers, so keep each value to one short
// line that can't imitate the rest of the report.
function clean(value: unknown) {
  return String(value ?? '(none)')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e]+/g, ' ')
    .slice(0, 80);
}

const total = (counts: Counts) =>
  [...counts.values()].reduce((sum, n) => sum + n, 0);

const top = (counts: Counts, max = 10) =>
  [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, max)
    .map(([name, n]) => `  ${n}  ${name}`);

export function createStats() {
  const visitors = new Set<string>();
  const users: Counts = new Map();
  const usage: Counts = new Map();
  const logins: Counts = new Map();
  let newAccounts = 0;
  let codesSent = 0;
  let failedSends = 0;
  const limits: Counts = new Map();
  const limited: Counts = new Map();
  const signs: Counts = new Map();
  const suspects: Counts = new Map();
  const targets: Counts = new Map();
  const errors: Counts = new Map();

  /** Something an attacker might do, tallied by sign, source and target. */
  const suspicious = (sign: string, line: any) => {
    bump(signs, sign);
    if (line.ip) bump(suspects, line.ip);
    if (line.email) bump(targets, line.email);
  };

  function add(line: any) {
    const event = String(line.event ?? '');
    // The report's own requests would otherwise count as usage.
    if (event.startsWith('report.')) return;
    if (line.level === 'error') bump(errors, event);

    if (event === 'session.check.start') {
      visitors.add(`${line.ip} ${line.userAgent}`);
    }
    if (event.endsWith('.end') && line.statusCode < 400) {
      bump(usage, event.slice(0, -'.end'.length));
      if (line.user) bump(users, line.user);
    }

    if (event === 'login.verify.succeeded') bump(logins, line.email);
    if (event === 'login.request.sent') codesSent++;
    if (event === 'login.request.send_failed') failedSends++;
    if (
      event === 'login.verify.cap_check.passed' &&
      line.reason === 'new_account'
    ) {
      newAccounts++;
    }

    if (event.endsWith('.cap_check.rejected')) {
      bump(limits, line.cap);
      bump(limited, line.email);
    }
    if (event === 'login.verify.rejected') {
      suspicious(`login refused: ${clean(line.reason)}`, line);
    }
    if (event === 'login.request.turnstile.rejected') {
      suspicious('failed the bot check', line);
    }
    if (event === 'login.request.ignored') {
      suspicious('address not on the allowlist', line);
    }
    if (event.endsWith('.invalid')) suspicious('malformed request', line);
    if (event === 'auth.invalid_token') suspicious('bad login token', line);
    // Signed-out visitors are normal; a signed-in user reaching too far isn't.
    if (event === 'auth.rejected' && line.role) {
      suspicious('signed in but not allowed', line);
    }
  }

  function render(from: Date, to: Date) {
    const day = (date: Date) => date.toISOString().slice(0, 10);
    const section = (title: string, rows: string[]) => [
      '',
      title,
      ...(rows.length ? rows : ['  none']),
    ];

    return [
      `shouldntve report, ${day(from)} to ${day(to)} (UTC)`,
      '',
      'USAGE',
      `  Unique visitors (IP and browser): ${visitors.size}`,
      `  Signed-in users: ${users.size}`,
      ...section('Successful requests by feature', top(usage, 20)),
      '',
      'LOGINS',
      `  Successful: ${total(logins)} by ${logins.size} people`,
      `  New accounts: ${newAccounts}`,
      `  Codes sent: ${codesSent}`,
      `  Codes that failed to send: ${failedSends}`,
      '',
      'POSSIBLE HACKING',
      'These are signs to check, not proof. Mistyped codes show up here too.',
      ...section('Signs', top(signs)),
      ...section('Busiest IPs in those signs', top(suspects)),
      ...section('Addresses in those signs', top(targets)),
      ...section('Limits hit', top(limits)),
      ...section('Addresses that hit a limit', top(limited)),
      ...section('ERRORS', top(errors)),
      '',
      'Requests blocked by the firewall or API throttling are not counted.',
      '',
    ].join('\n');
  }

  return { add, render };
}
