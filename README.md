# web-sell

## Repository status

This repository currently contains only this README. There is no application source code, package manifest, build configuration, deployment configuration, or test suite in the default branch.

## Development

No installation or run command is available until the application source and its runtime are added.

## Deployment

No deployment target or production service is defined in this repository. Do not configure a deployment from this placeholder alone.

## Next implementation step

Before adding code, define the product's purpose, intended users, required workflows, data handling, and deployment target. Then add the smallest working implementation together with setup instructions and automated checks.

## Security

Do not add credentials, API tokens, private keys, or production secrets to this repository. Use the secret-management facility provided by the chosen hosting platform.


## Cloudflare Worker source

The `workers/` directory contains the source exported from the deployed `jarvis-ai` and `jarvis-v2` Workers so security changes can be reviewed and tested in GitHub. Set all credentials as Cloudflare Worker secrets; never commit their values.

Security changes in this branch:
- Bound JSON and text request bodies before parsing.
- Remove wildcard browser CORS from the internal Jarvis API; the proxy calls it server-to-server.
- Compare the client bearer token using a fixed-length digest comparison.
- Reduce the signed session and HttpOnly cookie lifetime from one year to 30 days.

Run Worker helper tests from this directory with `npm test`. This branch has not been deployed.

Rate limiting uses Cloudflare's Workers Rate Limiting API. These counters are approximate and separate per Cloudflare location; they reduce bursts but are not a strict global quota. A strict cross-location limit for upstream AI-provider spend would require a Durable Object-backed counter. The configured limits are:

- Auth/setup: 5 requests per minute per client IP.
- Chat: 30 weighted units per minute per session (each chat request consumes 3 units).
- Proxy: 12 requests per minute per session.
- Logs: 60 requests per minute per authenticated client.

Deploy the API and proxy separately with the scripts in `workers/package.json`. Deploying the API first is recommended. Existing Cloudflare secrets must remain configured in the account; never place secret values in these files.
