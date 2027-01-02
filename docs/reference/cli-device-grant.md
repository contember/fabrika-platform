# The command line's OAuth grant

A person can hand an agent or a script on their machine a narrow, expiring grant to the console instead of a
`px_` key. They approve it in the browser with their own IAM session. The grant then acts as that person, narrowed
to one preset at one application. The `fabrika` CLI obtains it with the RFC 8628 device grant, and the console's
two RPC paths accept its tokens. Read with [`mcp-authoring.md`](mcp-authoring.md), which describes the same
authorization server serving MCP clients.

## Where it is served

Every Zerops installation deployed over https serves it, every Cloudflare installation does, and so does the local
stack. An existing Cloudflare installation also needs its `platform.yml` regenerated before Operations accepts the
grant ([release process](release-process.md)). The installation's IAM is the authorization server. It knows the command-line client as
`fabrika-cli`, a public client without a metadata document, and serves it two resources:

- `https://<console>/api/rpc`, Control's RPC;
- `https://<console>/operations/api/rpc`, Operations' RPC;
- `https://<IAM>/admin/rpc`, IAM's administration API, under the preset `admin` alone ([below](#iams-administration)).
  IAM serves it itself wherever it serves OAuth; no deploy configures it.

Each resource is served to one kind of client. These three go to the command-line client alone, through the device
grant; `/mcp` goes to the managed MCP clients alone, through an authorization code.

## Obtaining a grant

```bash
export FABRIKA_CONTROL_URL=https://<console>
export FABRIKA_CONTROL_CREDENTIAL_HELPER=<your helper>
fabrika control auth device --preset=deploy --app=<app id>
```

The CLI finds IAM from the console's origin alone. The resource metadata at
`/.well-known/oauth-protected-resource/api/rpc` names the authorization server, and that server's metadata names the
endpoints. It follows no redirect while it looks. It prints a page and a code on stderr. The person opens the page,
signs in within five minutes, checks the code, and picks the grant's lifetime: an hour, a day or a week. The grant lasts no longer than
the IAM session that approved it.

`--lifetime=<1h|24h|7d>` (`1d` and `168h` also name a day and a week) asks for one of those lifetimes; `admin` takes
`1h` alone. The CLI sends it as `lifetime` in seconds. The page preselects it, offers nothing longer, and IAM refuses
an approval that posts a longer one, so the person can only shorten it. IAM caps a request above the longest the
grant may have (a week, an hour for `admin`) to that longest and says so on the page; the CLI refuses such a flag
before it asks. Without the flag the page offers every lifetime with an hour preselected. An IAM release older than
the parameter ignores it and does the same.

| Preset    | On Control's RPC                                       | On Operations' RPC                     |
| --------- | ------------------------------------------------------ | -------------------------------------- |
| `read`    | `deploy.read`, `data.read` at the app                  | `operations.read` at the app           |
| `deploy`  | `read`, and `deploy.trigger`                           | `operations.read`                      |
| `operate` | `deploy`, and `secret.manage`, `app.manage`            | `operations.read`, `operations.triage` |
| `data`    | `data.read`, `data.manage` at the app                  | not covered                            |
| `request` | `access.request` at the app                            | not covered                            |
| `create`  | `app.manage` wherever the person holds it, with no app | not covered                            |

A token never holds more than the person who approved it. No preset carries access approval (`access.approve`),
namespaces, source connections, mail or data content, and Control refuses a delegated token in every flow that needs the person
themselves (`isPerson`). `data` runs `fabrika env maintenance`, `restore`, `recover`, `relocate-files`, `move-into-jurisdiction`,
`erase-originals`, `import` and `backups schedule`. Its token is no person, so on a protected environment whose `data` category waits for a person the
write becomes an approval request, as for a `px_` key ([ADR-0083](../decisions/0083-an-environment-chooses-what-waits-for-approval.md)).
`import` always becomes an approval request, on any environment, and the person who approves it needs
`data.content.write` granted globally ([ADR-0099](../decisions/0099-an-environment-imports-a-dump-it-did-not-take.md)).
`erase-originals --confirm` always becomes one too, except where the environment's `data` category is `refuse`, which refuses it
([ADR-0113](../decisions/0113-an-installation-holds-every-application-to-its-data-jurisdiction.md) §5).
`request` runs `fabrika control access request-grant`, `request-people`, `request-policy`, `request-policy-deletion`, `request-tools` and `request-key`, `apps delete` and `apps environments delete` with `--request`, and `register` stored as a request, and nothing else: the agent asks, and a person
decides in the console (ADR-0083 §8). Under the default `credentialCeiling: requester` a key it asks for may hold only
the actions the token holds, so a `request` grant asks for no key of any other action; where every protected
environment of the application sets `approver`, the page warns of each action the requester lacks instead.

### IAM's administration

```bash
fabrika control auth device --preset=admin
export FABRIKA_IAM_RPC_URL=https://<IAM's public origin>
fabrika control external-apps list
```

`admin` holds `iam.admin` on IAM's `/admin/rpc`, at no application and with no `--app`. That is the whole
installation's identity and access, and only a person who holds `iam.admin` gets a token that administers anything.
The approval page warns about it before Allow and offers one hour, nothing longer. Every call the grant makes writes
an `iam.admin.access` record, and every change its own record, under the person with the grant as the actor
(`oauth:<grant id>`, `fabrika-cli`). IAM checks the grant at every call, so revoking it on the account page, or signing
out, ends it at the next call. It is no console session: a procedure that needs the person in the console (passkeys,
deciding a grant request, SCIM, a requested key) refuses it, as it refuses a `px_` key.

The CLI finds IAM from the console's origin, as for the other presets, and keeps this refresh token under IAM's origin
(`origin=<IAM's origin>` to the helper), beside a console grant. `fabrika control external-apps` uses it when
`FABRIKA_IAM_PROVISIONING_KEY` is unset, and so does `oauth-clients list`; IAM writes an authoring client only for the
provisioning key, so `oauth-clients put` and `delete` need it.

## The credential helper

The refresh token goes to the helper and nowhere else. It is never printed. `FABRIKA_CONTROL_CREDENTIAL_HELPER` names
a command, run as `sh -c '<helper> get'` or `sh -c '<helper> store'`, in the style of a git credential helper:

- `get` reads `origin=<console origin>` on stdin and prints `refresh_token=<token>`, or nothing when it holds none;
- `store` reads `origin=<console origin>` and `refresh_token=<token>` on stdin.

A helper keeps one token per `origin` and reads nothing into the name: for a grant to an application the CLI passes a
made-up origin ([below](#with-the-cli)), and no request ever goes there.

A helper that keeps the token in the operating system's secret store is a few lines of shell. `FABRIKA_CONTROL_KEY`
wins when both variables are set, so an existing setup does not change.

## Using it

`fabrika control`, `fabrika env`, `fabrika operations` and `fabrika connect` use the grant when no key is set. Each
process trades the refresh token for an access token for the resource it calls, and keeps that token in memory only.

IAM rotates the refresh token on every refresh, and treats a second use of a spent one as a replay that revokes the
grant. So the CLI refreshes under a lock file per console in `fabrika/control-credentials` under `$XDG_CACHE_HOME`
(`~/.cache` when it is unset). It takes the lock, runs `get`, refreshes, runs `store`, and releases the lock. Two
processes on one machine therefore rotate in turn; a lock whose process has died is taken over. The lock does not span
machines: two machines that share one stored token revoke their grant.

Some failures cannot be retried, and the CLI says so:

- **A lost answer.** The CLI never sends a device code or a refresh token a second time after an answer that did not
  arrive: IAM may have spent it. The grant is then gone, and `fabrika control auth device` starts a new one.
- **A failed `store`** after a successful refresh leaves only the spent token behind, with the same outcome.

## An application environment

A person can also hand an agent a grant to one deployed application environment
([ADR-0090](../decisions/0090-a-device-grant-reaches-an-application-as-the-person.md)). The client is `agent-cli`, a
second public client without a metadata document, served application resources alone. The resource is the
environment's origin, `https://<host>`, and it is one while a group of the environment's approved contract lists the
caller `agent`. Its metadata is at `https://<host>/.well-known/oauth-protected-resource`. Every group of one RPC mount that
names callers names the same ones, so procedures only some of which are for agents take two mounts, under two paths.

The grant holds one scope:

| Scope                                                   | Reaches                                                                  |
| ------------------------------------------------------- | ------------------------------------------------------------------------ |
| `read` (the default)                                    | the queries and downloads of every group that lists `agent`              |
| `write`                                                 | their mutations and uploads too; refused until the environment allows it |
| `read:<dimension>=<value>`, `write:<dimension>=<value>` | as above, with the person's permissions narrowed to that one value       |

**The grant may also be cut to named actions**, each an `action:<action>` token beside the scope:
`write:project=p-1 action:deals.read action:deals.update`. The agent then gets those actions, where the person holds
them, and no other. An action is one the environment's approved contract declares, by its exact name; at most 32 of
them, 193 characters each, and 2048 characters of scope in all. The person sees each with its description and where they hold it, and may take
some away but add none. A procedure that asks for no action, only for membership, stays open to the agent while the
person holds at least one of the actions. An IAM that
serves this says `agent_action_scopes_supported: true` in its authorization server metadata; an older one refuses the
request with `invalid_scope`.

**An action may ask to be named.** The application declares it with `consent: 'explicit'`
([ADR-0109](../decisions/0109-declared-procedures-are-mcp-tools-the-proxy-serves.md)). A grant that names no action does
not hold it, and the page lists what the grant leaves out. A request that names it shows it in a list of its own,
unchecked, and the grant holds it only when the person checks it. IAM applies this at every exchange, so when an
application starts to ask, a grant given before that does not name the action loses it, and needs a new login with
`action:<action>`; one that names it keeps it. A grant given while the application asked keeps the names it was given
without: when the application stops asking, that grant still does not hold them, and a new login does. A mark that comes or
goes while the page is open makes the page ask to be opened again.

The device page shows the scope, and the actions the agent would get. The person picks the grant's lifetime: an
hour, a day, a week or thirty days, for `read` and `write` alike. The grant ends earlier when the approving login ends,
and the page shows when that is. The agent refreshes with rotating refresh tokens and gets a 300 s access token each time.
The person may approve `read` for a
`write` request, never the reverse. An environment serves `write` where Control's `agent-write` gate in IAM is
`open`: unprotected, or protected with `agent-write` `off` and no passkey. Under the strict default (`off` with a
passkey) Allow on a `write` request asks the person's passkey first, bound to the attempt, the scope, the actions and the lifetime;
the grant records it, and a `write` grant without it is not served there. A person without a passkey is offered `read`,
with a link to add one on the IAM account page. An environment with no gate mirrored serves `read` only. IAM reads the gate at every exchange, so a tightened gate refuses a `write` grant's
next token (`write_refused`).

### With the CLI

```bash
export FABRIKA_CONTROL_CREDENTIAL_HELPER=<your helper>
fabrika agent login https://<host> --scope=write:project=p-1 --action=deals.update --lifetime=7d --label='Import agent'
fabrika agent call https://<host> /api/deals.update --scope=write:project=p-1 --action=deals.update --input=deal.json
fabrika agent mcp https://<host> --scope=write:project=p-1 --action=deals.update
```

`login` prints the page and the code on stderr, waits for the person and stores the refresh token through the
[credential helper](#the-credential-helper). `--scope` is `read` when omitted. `--action` may be repeated;
without it the grant is not cut. When the person approves less than was asked, the command says what. Every command
refuses `--action` where IAM does not announce it.

`call` refreshes an access token, sends one request and prints the procedure's `result` as JSON on stdout. The access
token stays in the process. It posts the JSON of `--input` (a file, or `-` for stdin), or `{}` without it; `--get`
calls a procedure served over GET, with its input in the path's query string. A refusal goes to stderr and exits 1.
`call` neither sends nor receives files.

`mcp` is the stdio server of an MCP client. It hands each message the client writes to `POST https://<host>/mcp`
([MCP tools](application-runtime.md#mcp-tools)) with the grant's access token, which stays in the process, and each answer
back; it knows no tool itself. It runs until the client closes it and refreshes the token as it needs. In Claude Code,
with the helper's variable in the environment:

```bash
claude mcp add notes -- fabrika agent mcp https://<host> --scope=write
```

Without a grant it ends at once and names the login on stderr. An environment that serves no tools, a grant that ended and
too many calls come back as the error of the call, in words.

**An application may have one grant per scope and set of actions on one machine.** `call` and `mcp` use the grant that `login` asked
for with the same `--scope` and `--action`s, in any order. The CLI stores each under its own `origin`, `https://<host>.<hash of IAM, origin, scope and actions>.fabrika-agent.invalid`
(a port's colon becomes a dash), so a helper that knows only an origin keeps them apart and needs no change. `.invalid` is
no real domain. A second `login` with the same scope and actions replaces the stored grant; the older one stays valid until it ends
or the person revokes it on their account page, which is also how a grant is ended early: the CLI has no logout.

### With another client

Any RFC 8628 client obtains the grant; the requests below drive it with curl. Every request is a form post (`application/x-www-form-urlencoded`) without a client secret, every
answer is JSON, and an error answers `{ "error": "<code>" }` with status 400 (401 for `invalid_client`). Follow no
redirect: a 3xx is a failure.

1. **Discovery.** `GET https://<host>/.well-known/oauth-protected-resource` names the authorization server in
   `authorization_servers[0]`, the issuer. `GET <issuer>/.well-known/oauth-authorization-server` names the endpoints;
   on an installation they are `<issuer>/oauth/device_authorization`, `<issuer>/oauth/token` and `<issuer>/oauth/revoke`.

2. **Device authorization.** `scope` is one token from the table above, `read` when omitted, and any
   `action:<action>` tokens after it, separated by spaces. `agent_label` is the name
   the application shows for the agent: not blank, no surrounding space, no control character, at most 64 characters.
   `lifetime`, optional, is the grant's lifetime the agent asks for, in seconds: `3600`, `86400`, `604800` or
   `2592000`, and any other value is `invalid_request`. The person's page preselects it and offers nothing longer,
   so they approve it or a shorter one; the grant still ends with their login when that comes first. Without it the
   person picks from every lifetime, an hour preselected.

   ```bash
   curl -sS "$ISSUER/oauth/device_authorization" \
     --data-urlencode client_id=agent-cli \
     --data-urlencode resource=https://<host> \
     --data-urlencode scope=read:project=p-1 \
     --data-urlencode agent_label='Release notes agent' \
     --data-urlencode lifetime=604800
   ```

   It answers `device_code`, `user_code`, `verification_uri`, `verification_uri_complete`, `expires_in` (1800: the
   person has thirty minutes to open the link and decide) and `interval` (5). Show the person
   `verification_uri_complete`, or `verification_uri` and `user_code`. `invalid_target`
   means the host is no application resource (no group of its approved contract lists `agent`), `invalid_scope` a
   scope the client cannot ask for, or a dimension or an action the environment does not declare, and 429 with `retry-after` too many
   starts.

3. **The token poll.** Every `interval` seconds, until the person decides or `expires_in` passes:

   ```bash
   curl -sS "$ISSUER/oauth/token" \
     --data-urlencode grant_type=urn:ietf:params:oauth:grant-type:device_code \
     --data-urlencode client_id=agent-cli \
     --data-urlencode device_code="$DEVICE_CODE" \
     --data-urlencode resource=https://<host>
   ```

   `authorization_pending` means poll again, `slow_down` poll less often, `access_denied` the person refused,
   `expired_token` the code expired. Success answers `access_token`, `token_type: "Bearer"`, `expires_in`, `scope` (the
   scope the person approved) and `refresh_token`. The device code is spent by that answer.

4. **The refresh.** Before the access token expires:

   ```bash
   curl -sS "$ISSUER/oauth/token" \
     --data-urlencode grant_type=refresh_token \
     --data-urlencode client_id=agent-cli \
     --data-urlencode refresh_token="$REFRESH_TOKEN" \
     --data-urlencode resource=https://<host>
   ```

   It answers a new access token and a new `refresh_token`; keep the new one at once. A second use of a spent refresh
   token revokes the grant, and `invalid_grant` means the grant has ended.

5. **The revocation** (RFC 7009) of the access token or the refresh token revokes the whole grant, and answers 200 also
   for a token it does not know:

   ```bash
   curl -sS "$ISSUER/oauth/revoke" \
     --data-urlencode client_id=agent-cli \
     --data-urlencode token="$REFRESH_TOKEN" \
     --data-urlencode token_type_hint=refresh_token
   ```

The agent presents the access token as a bearer to the application, `Authorization: Bearer <token>`. The proxy verifies
it, exchanges it at IAM for the person's own application token, and calls the procedure with that: the application
sees the person (`ctx.principal`) and the agent (`ctx.agent`). At each exchange IAM reads the person's live permissions
and narrows them to the grant's value: a global grant becomes the same action at the value, a grant at the value stays,
and everything else is dropped, a grant at a container of the value included. What is left is cut to the grant's actions
when it names any. So a grant narrowed to project A reaches
what the person's grants at A reach and nothing at project B, apart from what the application itself declares to cross
values (a member reveal, a `readThrough` or `writeThrough` path, a member-bound access view, `unscoped` or `sql`, a job
the request kicks, which runs with its own workload authority, and a `connect` import).

## Ending a grant

A grant is bound to the IAM session that approved it, and IAM mints nothing for it once that session has ended. Signing
out ends it. So does an administrator revoking the session, or the person losing their access. The token can also be
revoked at IAM's revocation endpoint (RFC 7009), which revokes the whole grant. The person lists every grant that acts
as them, the command-line client's and each agent's, on IAM's account page (`<issuer>/auth/account`), grouped by the
application each reaches with when it was allowed, when it last renewed its access and when it ends, and revokes any of
them there after a confirmation; an administrator does the same from the user's page in the console. A revoked grant refuses its next
refresh, and an agent's next exchange, so an issued access token stops working within 300 s.
