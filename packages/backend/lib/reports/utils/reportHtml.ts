// The report as HTML, to bold its headers and italicize its subheaders.

const HEADERS = ['USAGE', 'LOGINS', 'POSSIBLE HACKING', 'ERRORS'];
const SUBHEADERS = [
  'Successful requests by feature',
  'Signs',
  'Busiest IPs in those signs',
  'Addresses in those signs',
  'Limits hit',
  'Addresses that hit a limit',
];

// The report quotes text that strangers typed, so none of it may be markup.
const escape = (text: string) =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Only whole lines we wrote are styled: quoted text is indented, and the
 * model's section gets no styling below its heading.
 */
export function toHtml(counted: string, observations?: string): string {
  const lines = counted.split('\n').map((line, i) => {
    const safe = escape(line);
    if (i === 0 || HEADERS.includes(line)) return `<strong>${safe}</strong>`;
    return SUBHEADERS.includes(line) ? `<em>${safe}</em>` : safe;
  });
  if (observations) {
    const [heading, ...rest] = observations.split('\n');
    lines.push('', `<strong>${escape(heading)}</strong>`, ...rest.map(escape));
  }
  return `<div style="white-space: pre-wrap">${lines.join('\n')}</div>`;
}
