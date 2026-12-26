# Working in this repo

Add or update tests with every change that affects behavior.

- Frontend: Vitest, in `*.test.tsx` files next to the code.
  `npm test --workspace packages/frontend`
- Backend: Jest, in `packages/backend/test/`.
  `npm test --workspace packages/backend`

## Logging

Backend logs are one JSON object per line, written with `log` from
`packages/backend/lib/utils/log.ts`. Don't add `console` calls.

```ts
log.info('login.verify.matched', 'Code matched', { email });
```

[docs/logging.md](docs/logging.md) lists the fields and events that reports
rely on. Update it when you add or rename one.

- **Always** an `event` and a `message`. Add other fields, such as `email`, as
  needed. `level` and `requestId` are filled in for you.
- **`event`** is lowercase words separated by dots, from the flow to the step:
  `login.request.cap_check`, `login.request.cap_check.passed`,
  `login.verify.matched`. Use `_` within a word group.
- **`message`** is a short sentence for a person. Put values in fields, not in
  the message, so they can be filtered.
- **Every handler** is wrapped in `withLogging('<flow>', handle)`, which logs
  `<flow>.start` and `<flow>.end`.
- **Checks and limits** log the check, then `.passed` or `.rejected`. A
  `.rejected` line says which limit was hit (`cap`) and its value (`limit`).
- **Levels:** `info` for normal steps, `warn` for refusals and limits, `error`
  for failures.
- **Never log** codes, tokens, cookies or secrets. Request headers are logged
  from an allowlist in `log.ts`; add to it rather than logging all of them.

Older `console` calls in Psychic, Polymarket and sports are turned into JSON as
`<flow>.info` (or `.warn`, `.error`). Give them their own events when you touch
them. Tests silence log output (`test/quietLogs.ts`); replace `sink.write` to
check lines.
