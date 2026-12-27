# Shouldntve

## Configuration

Deploys need two gitignored files. A new clone or `git worktree` does not have
them, so create or copy them before building. Variables set in the shell work too.

`packages/frontend/.env.production` (the build fails without `VITE_API_URL`):

| Variable       | Value                                          |
| -------------- | ---------------------------------------------- |
| `VITE_API_URL` | API Gateway URL (`RestApiUrl` output of `BackendStack`), without a trailing slash |
| `VITE_TURNSTILE_SITE_KEY` | Optional. Cloudflare Turnstile site key for the login page |

`packages/backend/.env` (`cdk synth`, `diff` and `deploy` fail if a required
variable is empty). `packages/backend/.env.example` lists them all
for copying:

| Variable                 | Required | Used for                               |
| ------------------------ | -------- | -------------------------------------- |
| `SES_FROM_ADDRESS`       | yes      | SES-verified sender of login and score emails |
| `ANTHROPIC_API_KEY`      | yes      | Psychic predictions                    |
| `PEXELS_API_KEY`         | yes      | Psychic pictures                       |
| `API_SPORTS_KEY`         | yes      | Sports scores                          |
| `FRONTEND_ORIGIN`        | no       | CORS origin (default `https://shouldntve.com`) |
| `AUTH_ALLOWED_EMAILS`    | no       | Comma-separated emails allowed to sign in (empty: anyone) |
| `MAX_FAILED_OR_IGNORED_UNIQUE_LOGIN_EMAILS_PER_DAY` | no | Different addresses that can be sent codes that fail or go unused, per day, UTC (default 50, at most 1000; 0 stops all codes). Admins are exempt |
| `REPORT_EMAIL` | no | Where the usage and security report goes, comma-separated (empty: no report) |
| `REPORT_LLM_MODEL` | no | `true` adds a model's observations to the report, through Amazon Bedrock (default: off). See Report below |
| `MAX_NEW_ACCOUNTS_PER_MONTH` | no | New accounts per calendar month, UTC (default 50; 0 closes sign-ups). Admins are exempt |
| `ADMIN_EMAILS`           | no       | Comma-separated permanent admins. See Access below |
| `PSYCHIC_DAILY_LIMIT_PER_USER` | no | Claude calls, and new predictions, per user per day (default 20) |
| `PSYCHIC_DAILY_LIMIT_TOTAL` | no | The same across all non-admin users (default 200) |
| `TURNSTILE_SECRET_KEY`   | no       | Turnstile secret key; login requests are checked when set |
| `SPORTS_RECIPIENT_EMAIL` | no       | Recipient of score emails              |

### Turnstile (bot check on login)

Create a widget for `shouldntve.com` in the Cloudflare dashboard, put its site
key and secret key in the files above, and deploy the frontend and backend
together. Set both or neither: a secret without a site key blocks all logins.

## Access

| Role | Who | Can |
| ---- | --- | --- |
| `blocked` | Set by an admin | Sign in, but nothing else |
| `guest` | Every new sign-up | See and edit their own profile |
| `member` | Promoted by an admin | Also Psychic and Polymarket |
| `admin` | `ADMIN_EMAILS`, or promoted by an admin | Everything, including roles and the sports email |

Admins change roles on the Users page. Addresses in `ADMIN_EMAILS` are always
admins and can't be demoted there.

A member sees, reveals, deletes and tests only the predictions they created.
Any member with a prediction's link can open and answer it.

## Local development

`npm run dev` needs a deployed backend. `BackendDevStack` (us-west-2) is a
separate copy of it for `http://localhost:5173`, with its own database and no
WAF. Its email goes through SES in us-west-2, so while that region is in the SES
sandbox, verify the sender and every recipient there.

1. Copy both example files, then fill them in:

   ```bash
   cp packages/backend/.env.development.example packages/backend/.env.development
   cp packages/frontend/.env.development.local.example packages/frontend/.env.development.local
   ```

2. Deploy the dev backend, with your AWS account signed in. The first time,
   bootstrap the region:

   ```bash
   cd packages/backend
   npm run cdk:dev -- bootstrap aws://765868434033/us-west-2
   npm run cdk:dev -- deploy
   ```

3. Put the `RestApiUrl` output, without its trailing slash, in
   `.env.development.local`, then run `npm run dev` in `packages/frontend`.

The login cookie is cross-site from localhost, so use a browser that allows
third-party cookies, such as Chrome.

## Logs

Each Lambda writes JSON lines to CloudWatch with `level`, `event`, `message`
and `requestId`. Every request logs `<flow>.start` and `<flow>.end`, and login
adds its steps in between. Lines include email addresses, never codes or tokens.

| Look for | Event |
| -------- | ----- |
| A send limit was hit (`cap` says which) | `login.request.cap_check.rejected` |
| The monthly account limit was hit | `login.verify.cap_check.rejected` |
| A Psychic daily limit was hit | `psychic.cap_check.rejected` |

In Logs Insights, select the log groups and run:

```
fields @timestamp, event, message, email, cap, limit
| filter event like /cap_check.rejected/
| sort @timestamp desc
```

Logs are kept for 13 months. For monthly reports, including with an LLM, see
[docs/logging.md](docs/logging.md).

Requests stopped by the WAF or API Gateway throttling never reach a Lambda, so
they aren't in these logs.

## Report

With `REPORT_EMAIL` set and the backend deployed, a summary of usage, logins,
possible hacking and errors is emailed every 14 days. Admins can also send it
from the Users page. Both cover the last 14 days.

### Model observations (optional)

The counts are fixed rules. Set this to have a model on Amazon Bedrock also
read the logs and add a short, labelled section on what counting misses:

```
REPORT_LLM_MODEL=true
```

`true` means DeepSeek V3.2 (`deepseek.v3.2`). You can give another Bedrock
model or `us.`/`global.` inference profile ID instead, for example
`qwen.qwen3-next-80b-a3b`. Leave it empty to turn it off.

- **Access:** send the model a message in the Bedrock console playground first.
  Claude models also need Anthropic's use case form, once per AWS account.
- **Data:** up to 150,000 characters of log lines, with emails and IP
  addresses, go to Bedrock in your AWS account. A plain model ID is processed
  in the stack's region, a `us.` profile in US regions. If you have turned on
  Bedrock model invocation logging, a copy is stored there too.
- **Retention:** some models, such as Claude Opus 5.6 and Fable, only run if
  you let AWS keep prompts for up to 30 days for review. The default does not.
- **Cost:** billed by Bedrock for each report, at most about 50,000 input
  tokens plus the answer.
- **Trust:** strangers can put text in the logs, so treat the section as a
  lead to check. It can't do anything but appear in the email.

## Build

Install with `npm ci`, which never rewrites `package-lock.json`. Use
`npm install` only to add or upgrade packages, ideally with npm 11.21.3 or newer:
npm 11.6.2, for one, rewrites unrelated parts of the lockfile.

```bash
npm ci

cd packages/frontend
npm run build

cd ../../packages/frontend-deploy
npm run cdk deploy

cd ../../packages/backend
npm run build
npm run cdk deploy
```

## Test

Every change comes with tests. CI runs them on each pull request.

```bash
npm test --workspace packages/frontend  # Vitest
npm test --workspace packages/backend   # Jest
```
