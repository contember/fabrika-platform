# canvas-share

Cloudflare Worker that hosts shared agent-canvas snapshots.

## Architecture

- **R2 (`BLOBS`)** stores share payloads, compiled canvas JS, JSX source, and reviewer-uploaded annotation images.
- **KV (`FEEDBACK`)** stores individual feedback entries (sortable keys for `since` queries) and rate limit counters (TTL 120s).
- **Static assets (`ASSETS`)** serve runtime bundles (`runtime.js`, `components.js`, `preact-compat.js`, `client.js`, `client.css`) and the review widget (`review.js`) — these are mirrored from `daemon/dist/` automatically by `bun run build`.
- **Durable Object (`REVIEWS`, class `ReviewProject`)** keeps one remote review project per instance: its sealed threads, the origins allowed to write and the agent token's hash, and the WebSockets of its reviewers and waiting agent. Sealed screenshots go to R2 under `reviews/{projectId}/screenshots/`.

Validation is enforced with [Zod](https://zod.dev). Limits are centralized in [`src/types.ts`](src/types.ts).

## Infrastructure as code

The Cloudflare config is defined programmatically in [`oblaka.ts`](oblaka.ts)
using [`oblaka-iac`](https://github.com/contember/oblaka). The committed
[`oblaka.ts`](oblaka.ts) is the source of truth; the wrangler configs are auto-generated — never edit them by hand.
Both are **committed**, and each carries its own env's `migrations` array, the only record of the `ReviewProject`
Durable Object's migration history: oblaka reads it back when it regenerates that file.

| Command                  | Generates                          | Used for                |
| ------------------------ | ---------------------------------- | ----------------------- |
| `bun run oblaka`         | `wrangler.jsonc` (env `local`)     | local dev via Miniflare |
| `bun run provision:prod` | `wrangler.prod.jsonc` (env `prod`) | production deploy       |

After changing `oblaka.ts`, regenerate **both** files and commit them. `wrangler.prod.jsonc` holds the real resource ids
and CI deploys exactly that file, so it can only come from `provision:prod`, which reads oblaka's remote state. Running
oblaka for env `prod` without `--remote` writes placeholder names and ids into it.

### Provisioning

Creating or changing Cloudflare resources is a separate, manual step, so the CI deploy never needs the right to do it. After a change to `oblaka.ts` that adds or changes a resource, someone with that right runs, from this directory:

```bash
CLOUDFLARE_ACCOUNT_ID=<account id> bun run provision:prod   # credentials: CLOUDFLARE_API_TOKEN or `wrangler login`
```

It creates what is missing, records it in oblaka's state (KV namespace `agent-state-kv`) and rewrites
`wrangler.prod.jsonc`; commit that file. A change that adds no resource (a var, a compatibility flag, a Durable Object
class migration) only needs `bun run provision:prod --dry-run`: it reads the state, changes nothing on Cloudflare and
still rewrites the file, so read access is enough. Never use `--dry-run` when a resource is added: the file would get a
placeholder id.

`oblaka-iac` prefixes the Worker, R2 bucket and KV namespace names with the env (e.g. `canvas-share-blobs` becomes
`prod-canvas-share-blobs`).

The CI deploy's API session serves only what is registered for the `canvas-share@<env>` application: the Worker, its KV
namespace, R2 bucket and Durable Object classes. A new resource or Durable Object class is registered there before the
first deploy that binds it, or that deploy is refused.

## Local development

```bash
cd packages/canvas-share
bun install

# Build daemon bundles AND auto-copy them into ./public/assets
cd ../..
bun run build

# Start the worker locally via Miniflare (no Cloudflare account needed).
# `bun run dev` runs `oblaka` first to regenerate wrangler.jsonc, then
# starts wrangler dev --local.
cd packages/canvas-share
bun run dev

# Point the daemon at it
cd ../..
CANVAS_SHARE_ENDPOINT=http://127.0.0.1:8787 bun bin/agent-canvas.ts daemon restart
```

Then click **Share** on any revision in the canvas UI.

## Testing

```bash
cd packages/canvas-share
bun test            # unit tests for validation, util
bun run typecheck   # typecheck src/
```

## Continuous deployment

A release tag (`v*`) deploys the worker to `prod` in `release.yml`, once the full CI of the tagged commit is green.
`canvas-share-deploy-prod.yml` does the same by hand (`workflow_dispatch`, from a release tag), after its own run of the
full CI. A tag up to v0.9.0-dev.112 carries the older workflow, which does not wait: do not dispatch from one. Both call
the reusable `canvas-share-deploy.yml`, which:

1. Installs deps + builds the daemon runtime bundles (auto-mirrored into `public/assets/`)
2. Opens a 10-minute Cloudflare API session with the job's GitHub OIDC token
   ([`contember/wrangler-oidc-session`](https://github.com/contember/wrangler-oidc-session)); the job holds no
   Cloudflare token. This package pins Wrangler exactly to 4.176.0, the version the broker's record of Wrangler's
   calls is made against: another version can make a call the broker refuses.
3. Runs `bunx wrangler deploy --config wrangler.<env>.jsonc --secrets-file <file>`. The file carries
   `SHARE_AUTH_TOKEN` when it is configured for the env; a secret left out keeps its previous value.

It does not create or change any resource; see [Provisioning](#provisioning).

### Required GitHub secrets

Set on the GitHub environment the deploy runs in (`prod`):

| Name                                  | Kind     | Purpose                                                         |
| ------------------------------------- | -------- | --------------------------------------------------------------- |
| `CANVAS_DEPLOY_BROKER_URL`            | secret   | Origin of the API broker the deploy opens its session against   |
| `CANVAS_DEPLOY_CLOUDFLARE_ACCOUNT_ID` | variable | Account id the worker deploys to                                |
| `SHARE_AUTH_TOKEN`                    | secret   | Bearer token daemons must use to POST (optional; open if unset) |

Use the GitHub Environment (`Settings → Environments → prod`) to gate prod deploys behind a manual approval if you want belt-and-suspenders safety.

## Setting up and deploying by hand

Production is deployed by the workflows above, never from a checkout: only they wait for the full CI.

1. (Recommended) Generate a shared bearer token to gate share creation:
   ```bash
   openssl rand -hex 32 | bunx wrangler secret put SHARE_AUTH_TOKEN --config wrangler.prod.jsonc
   ```
   Without this, anyone on the internet can pump shares into your R2 bucket.
   Set the same value as `CANVAS_SHARE_AUTH_TOKEN` on the daemon side.

2. (Optional) Override default 30-day share expiration:
   ```bash
   echo "604800" | bunx wrangler secret put SHARE_TTL_SECONDS --config wrangler.prod.jsonc  # 7 days
   ```

3. Deploy the committed `wrangler.prod.jsonc` of a release tag.
   On a fresh account, run [Provisioning](#provisioning) first:
   ```bash
   gh workflow run canvas-share-deploy-prod.yml --ref v1.2.3
   ```

4. Configure the daemon:
   ```bash
   export CANVAS_SHARE_ENDPOINT=https://prod-canvas-share.<subdomain>.workers.dev
   export CANVAS_SHARE_AUTH_TOKEN=<the token you generated>
   bunx agent-canvas daemon restart
   ```

The Share button in the canvas UI lights up once the daemon sees `CANVAS_SHARE_ENDPOINT`.

## Endpoints

| Method | Path                               | Purpose                                         | Auth               |
| ------ | ---------------------------------- | ----------------------------------------------- | ------------------ |
| GET    | `/health`                          | Health check                                    | none               |
| POST   | `/shares`                          | Create a new share                              | `SHARE_AUTH_TOKEN` |
| POST   | `/shares/:shareId/revoke`          | Revoke / delete a share                         | `ownerToken`       |
| GET    | `/shares/:shareId/feedback?since=` | List feedback entries (called by daemon poller) | none (capability)  |
| GET    | `/s/:shareId`                      | HTML shell for reviewers                        | none (capability)  |
| GET    | `/s/:shareId/meta`                 | Share metadata                                  | none               |
| GET    | `/s/:shareId/canvas/:filename`     | Serve compiled canvas JS / JSX source           | none               |
| POST   | `/s/:shareId/feedback`             | Submit feedback (called by reviewer browser)    | none               |
| POST   | `/s/:shareId/upload`               | Upload annotation image                         | none               |
| GET    | `/s/:shareId/uploads/:filename`    | Serve uploaded image                            | none               |

### Remote review

A remote review project is created by `agent-canvas review share` and lives in its own `ReviewProject` Durable Object.
Every body field the worker stores (anchors, comments, screenshots) is ciphertext sealed by the reviewer's browser or
the agent's CLI; the worker reads only thread ids, states, comment authors and timestamps.

| Method          | Path                                                            | Purpose                                     | Auth                                              |
| --------------- | --------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------- |
| POST            | `/reviews`                                                      | Create a project for a list of origins      | `SHARE_AUTH_TOKEN`                                |
| GET, POST       | `/review/:projectId/threads`                                    | List threads, create one                    | allowed `Origin`                                  |
| POST            | `/review/:projectId/threads/:id/{comments,send,resolve,reopen}` | Reviewer actions                            | allowed `Origin`                                  |
| DELETE          | `/review/:projectId/threads/:id`                                | Delete a thread and its screenshot          | allowed `Origin`                                  |
| POST            | `/review/:projectId/notes/send`                                 | Send every unsent note                      | allowed `Origin`                                  |
| GET (WebSocket) | `/review/:projectId/ws`                                         | Threads and agent presence for the widget   | allowed `Origin`                                  |
| GET, POST       | `/review/:projectId/agent/{threads,claim}`                      | List threads, claim the sent ones           | `Bearer <agent token>`                            |
| POST, GET       | `/review/:projectId/agent/threads/:id/{reply,screenshot}`       | Answer a thread, read its screenshot        | `Bearer <agent token>`                            |
| GET (WebSocket) | `/review/:projectId/agent/ws`                                   | Wakes a waiting agent when threads are sent | subprotocols `agent-canvas-review, <agent token>` |

The project id is the reviewer's write capability, carried only by the reviewer's link together with the key; browser
requests must also come from an origin the project was created for. Writes are limited to 120 a minute per project, a
project to 1000 threads, a thread to 200 comments.

## Rate limits

Per-IP, per-minute, sliding window (KV-backed). Tweak in [`src/types.ts`](src/types.ts).

| Bucket         | Limit        |
| -------------- | ------------ |
| Share creation | 5/min        |
| Feedback POST  | 20/min/share |
| Upload         | 30/min/share |

## Security model

- **Capability URLs** — anyone with `/s/:shareId` (24-char hex, ~96 bits entropy) has full view+comment access. Brute-forcing is impractical.
- **Owner token** — returned to the daemon at create time, required to revoke. Stored in the daemon's session metadata so the canvas author can revoke from the Share dialog. A revoked share answers 404 on every route, its feedback list and uploads included.
- **Optional shared bearer token** (`SHARE_AUTH_TOKEN`) — gates share creation so only authorized daemons can push to the worker.
- **No reviewer auth** — reviewers self-report a name (stored locally in their browser), there is no signup. Suitable for "send to a colleague" flows, **not** public publishing.
- **Per-share TTL** — defaults to 30 days. An expired share answers 404 on every route, its feedback list and uploads included; its feedback is eventually purged by KV's TTL.
- **Size limits** — share payload max 2 MB, feedback body max 256 KB, image upload max 5 MB.
- **Structured responses** — a feedback body may carry `responses`, the reviewer's answers to the canvas inputs (`agent-canvas/share/responses`): a list in a plaintext body, one ciphertext blob of that list in an encrypted body. The worker stores them with the entry and returns them from `GET /shares/:shareId/feedback`.
- **Uploads** — PNG, JPEG, GIF and WebP only, decided by the content's signature. Every upload is served with `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox` and `Cache-Control: private, max-age=300`; a stored file of any other type is served as a download.
- **Validation** — all incoming bodies are validated by Zod schemas before any storage write.
