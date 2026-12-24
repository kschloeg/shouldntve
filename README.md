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
variable is empty):

| Variable                 | Required | Used for                               |
| ------------------------ | -------- | -------------------------------------- |
| `SES_FROM_ADDRESS`       | yes      | SES-verified sender of login and score emails |
| `ANTHROPIC_API_KEY`      | yes      | Psychic predictions                    |
| `PEXELS_API_KEY`         | yes      | Psychic pictures                       |
| `API_SPORTS_KEY`         | yes      | Sports scores                          |
| `FRONTEND_ORIGIN`        | no       | CORS origin (default `https://shouldntve.com`) |
| `AUTH_ALLOWED_EMAILS`    | no       | Comma-separated emails allowed to sign in (empty: anyone) |
| `ADMIN_EMAILS`           | no       | Comma-separated emails that can read and write all user records (empty: nobody; users see only their own) |
| `TURNSTILE_SECRET_KEY`   | no       | Turnstile secret key; login requests are checked when set |
| `SPORTS_RECIPIENT_EMAIL` | no       | Recipient of score emails              |

### Turnstile (bot check on login)

Create a widget for `shouldntve.com` in the Cloudflare dashboard, put its site
key and secret key in the files above, and deploy the frontend and backend
together. Set both or neither: a secret without a site key blocks all logins.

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
