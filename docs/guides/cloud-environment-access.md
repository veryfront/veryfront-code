---
title: "Manage Cloud environment access"
description: "Verify protected environments and make an environment public."
order: 510
---

Veryfront Cloud creates `preview`, `staging`, and `production` environments.
Each environment is protected by default. Use this guide when a browser, CI
check, or API client must reach a deployed environment.

Cloud environment access is separate from
[`security.auth.oidc`](./application-auth.md). Use Cloud environment access for
deployment visibility and application authentication for end-user identity
inside the app. A protected preview URL can require both gates.

## Check a protected environment

Open the environment URL in a browser signed in as a project member. On a
Veryfront environment host, the browser may visit the API and return to the
same page to establish a session for that project and host. Allow cookies and
redirects. If prompted, sign in again as a project member.

To inspect an unauthenticated response, probe a route the project serves:

```bash
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' \
  <environment-url>/<route>
```

An unauthenticated request receives a `302` sign-in redirect. The sign-in apex
depends on the host serving the environment:

- `*.veryfront.com` redirects to `https://veryfront.com/sign-in`.
- `*.preview.veryfront.org` redirects to `https://veryfront.org/sign-in`.

Sign in on the site in `redirect_url`, then open the environment URL again.

## Authenticate a non-browser client

A non-browser client can still authenticate with the `authToken` cookie.
For CI, use an environment access token as shown below. That token works
without an extra header.

If your client sends a project member's session token to a Veryfront
environment host, also set `Sec-Veryfront-Probe` to the unpadded base64url
encoding of the SHA-256 digest of the UTF-8 token. Hash just the token value.
The proxy accepts the default `cors` mode of Node fetch with this confirmation.
The deployment CLI sends the confirmation automatically. Keep session tokens secret and account for
their expiration.

`VERYFRONT_API_KEY` does not open a protected environment on its own. It
authenticates the CLI against the Cloud API, not requests to the deployed app.
Exchange it for an environment access token for the key owner instead. The gate
accepts it for five minutes, and the Cloud API refuses it as a session.
`veryfront deploy` performs this exchange to probe the environment it
deployed. Use `veryfront env token` to mint the same bound credential for a
manual check or a later CI smoke test:

```bash
set -euo pipefail
TOKEN="$(veryfront env token --env production --project <PROJECT_ID>)"
STATUS="$(curl -sS -o /dev/null -w '%{http_code}' \
  --cookie "authToken=$TOKEN" <environment-url>/<route>)"
[ "$STATUS" = "200" ] || { echo "expected 200, got $STATUS" >&2; exit 1; }
unset TOKEN
```

Compare against the status the route normally returns. The probe does not
follow redirects: a `302` means the gate refused the token, not that the app
answered, and the comparison turns it into a failed job. The token lives five
minutes and an expired token is refused the same way, so mint it immediately
before the probe rather than once for a long suite. The token is bound to
the project and environment named in the exchange. A key scoped to another
project, or a key whose owner is not a member of the project gets a `403` at
the exchange. Human output contains only the token so command substitution can
capture it without placing the credential in shell history. With `--json`, read
the token from `.data.access_token` and its API-provided lifetime from
`.data.expires_in`.

## Make an environment public

In Veryfront Studio:

1. In your project, open **Runtime** > **Environments**.
2. Select **Open** on the environment.
3. Under **Who can use it**, select **Anyone with the link**.
4. Select **Make public**.

Keep protection enabled for internal or unreleased environments.

## Verify it worked

Repeat the route probe:

```bash
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' \
  <environment-url>/<route>
```

Validate the status that route normally returns. Do not require a `200` from
the environment root when the project has no static page at `/`.

See [Deployment behavior](./deploying.md) for readiness and URL semantics.
See [Environments and deployments](https://veryfront.com/docs/cloud/apis/deployment#environments-and-deployments) for
environment variables, custom domains and dedicated servers through the API.
Access tokens belong to
[Identity and access](https://veryfront.com/docs/cloud/apis/identity-and-access).
