# A key for an application's own actions, asked for by an agent

**In short**

- Most of this is built and in use: a deployed application is already called by an agent this way. Under
  [ADR-0090](../decisions/0090-a-device-grant-reaches-an-application-as-the-person.md) an agent asks for access to one
  application environment, a person approves it once in the browser (a write at a protected environment with a passkey),
  and the credential reaches only the agent. What was missing is a `fabrika` command for it.
- **Decided: options A and B.** A is that command, `fabrika agent`
  ([reference](../reference/cli-device-grant.md#with-the-cli)); the platform does not change. B then lets the agent ask
  for named actions only, and needs a platform release.
- **Decided against option C**, a real `px_` key through `request-key`: an agent stays bound to the sign-in of its person.
  A stolen key works unnoticed until it expires, also after the person has left.

## The need

An agent works with a deployed application: it reads records and changes some of them, through the application's own
procedures. It should ask for exactly that, the person should approve once with a passkey, and nobody between the two
should see the credential.

`fabrika control access request-key` looks like the way and is not. It takes the actions of Control only (deploys,
secrets, data operations). An application's own action, such as `deals.update`, is refused as "not an action of
Control".

## What ADR-0090 already covers

It is built in IAM, in the proxy and in the framework. The steps are in
[`cli-device-grant.md`](../reference/cli-device-grant.md#an-application-environment).

| Part of the need                            | ADR-0090 today                                                                                                                                                                                  |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An agent asks for access to one application | Yes. It names the environment's origin, `read` or `write`, optionally one value (`write:project=p-1`), a lifetime and a label.                                                                  |
| A person approves once with a passkey       | Yes for `write` at a protected environment, by default. A `read` grant, and any grant at an unprotected environment, takes a sign-in only.                                                      |
| The credential reaches only the agent       | Yes, though not as an encrypted message. IAM answers it over TLS to the process that holds the device code. It passes neither Control nor the approver's browser, and IAM stores only its hash. |
| Only the actions the agent needs            | No. The agent gets everything the person may do there, narrowed to reads and to one value at most.                                                                                              |
| Works without the person                    | No. It acts as the person and ends with the login they approved it under.                                                                                                                       |
| A command for it                            | Not before option A. Another client can drive it with five requests, and then has to keep and rotate the refresh token itself.                                                                  |

Two conditions apply today and stay in options A and B:

- **The application must list the caller `agent`**, and it does so for a whole RPC mount at once: every group of one mount
  that names callers names the same ones, in the same order. To open only some procedures to agents, their groups go to
  a mount of their own, under another path. Of the examples only `examples/app` lists `agent`. Adding it changes the
  contract, so it takes a deploy, and it shows in the approval of that deploy.
- **The grant ends with the approving login.** After a password sign-in that is up to 30 days. After an OIDC sign-in it
  is 12 hours by default (`FABRIKA_IAM_OIDC_SESSION_HOURS`), so "approve once" then means once a day.

## Option A: a command over the grant that exists (built first)

```bash
fabrika agent login https://crm.example.com --scope=write:project=p-1 --lifetime=24h --label='Import agent'
fabrika agent call  https://crm.example.com /api/deals.update --scope=write:project=p-1 --input=deal.json
```

```mermaid
sequenceDiagram
  participant A as Agent (fabrika)
  participant I as IAM
  participant P as Person
  participant X as Proxy and application
  A->>I: starts with application, scope, lifetime, label
  I-->>A: link and code
  A->>P: shows the link
  P->>I: checks the scope, approves with a passkey
  A->>I: asks with the device code
  I-->>A: refresh token and a 300 s access token
  A->>X: calls a procedure with the access token
  X->>I: exchanges it for the person's token, narrowed
```

- **Who asks:** any process that reaches the environment's origin. It needs no credential; IAM limits how often one
  starts.
- **Who approves:** the person whose rights are used, for themselves. No administrator takes part.
- **What it may do:** what the person may do there now, on the mounts that list `agent`, narrowed by the scope. A right the
  person loses is gone within 300 s.
- **For how long:** an hour, a day, a week or 30 days, never past the login. The person may shorten it.
- **Delivery:** the refresh token goes to the credential helper the CLI already uses, and never to the output.
  `agent call` keeps the access token in memory, so no secret enters the agent's conversation.
- **Reuses:** the device flow, the refresh under a lock and the helper in `packages/cli/src/control-oauth.ts`, which
  before this option fixed the client `fabrika-cli` and the console's resources.
- **Changes:** the CLI and its documentation. The client and the resource become parameters, and `call` sends one JSON
  request. No server, schema or protocol change, so installations need no upgrade.
- **Two grants to one application:** a credential helper knows only an origin, so a second grant with another scope would
  replace the first. The CLI therefore gives each scope a made-up origin of its own under `.invalid`. No helper changes.
- **Leaves out:** a choice of single actions, agents without their person, file uploads and downloads, and a `logout`: the
  person revokes the grant on their account page, and the helper has no way to forget a token.

## Option B: A, and the agent names the actions

The agent adds `--action=deals.update --action=deals.read`. The person sees the list on the approval page and may take
actions away, never add any.

- **Who asks, who approves, how long, delivery:** as in A.
- **What it may do:** the person's live rights cut to those actions, then to the value. IAM cuts them at each exchange
  with `narrowPermissions`, which it already uses for other ceilings, so the token carries the smaller set and neither
  the proxy nor an application changes.
- **Changes:** a parameter at the start of the device flow, checked against the actions the environment's approved
  contract declares; a nullable column on the attempt and on the grant, on SQLite and Postgres; the approval page; the
  exchange; the test kit's stand-in; the CLI.
- **Watch out:** an older IAM ignores a parameter it does not know and would grant the whole set. The CLI must stop
  unless IAM's metadata says it knows the parameter.
- **Leaves out:** agents without their person. A procedure that asks only for membership, not for an action, stays open to
  the agent whatever the list says.

This is the open question "`write` narrowed to fewer actions" of
[the login design](../specs/agent-login-into-applications.md#open-questions).

## Option C: `request-key` for an application's actions

`fabrika control access request-key --app=crm --env=prod --action=deals.update --expires-in=604800 --wait` asks Control,
a person decides on the approval page, and IAM issues a service key encrypted to the agent's public key.

- **Who asks:** a principal with `access.request` at the application in Control.
- **Who approves:** an IAM installation administrator with a passkey, as for a Control key. The rule that the approver
  holds every action of the key would have to read their rights at the application, not in Control.
- **What it may do:** exactly the named actions, at one environment, optionally in one scope value. It acts as a machine,
  so it works only on groups that list `machine`, and the application sees no person behind it.
- **For how long:** at most 30 days, independent of anyone's login.
- **Delivery:** as today: a JWE that only the private key in the asking process opens, handed out once.
- **Reuses:** the request, its approval page, the delivery and its clean-up. IAM's `provisionRequested` takes the
  application from its input and already refuses anything but exact actions at a contract application, so by reading it
  needs no change. This was not run.
- **Changes in Control:** a target environment beside "every environment"; the actions checked against that
  environment's approved contract, as a requested role is; the approver's check; the page; the CLI.
- **The decision it forces:** by default a requested key may hold only what the asking agent itself holds
  (`credentialCeiling: requester`). The agent's Control credential holds no action of any application, so the default
  would refuse every such request. Either the rule reads the rights of the person behind the agent, or this kind of
  key has a rule of its own.
- **Leaves out:** the person's identity in the application's records. Audit names the key; only the approval request
  names the person.

## What an attacker gains with the agent's session

Assume they read everything the agent's process and user account can read. No option stops them from acting while they
are inside. The options differ in what they carry away.

|                             | A                                                                               | B                      | C                                                         |
| --------------------------- | ------------------------------------------------------------------------------- | ---------------------- | --------------------------------------------------------- |
| What they reach             | all the person may do there, within the scope                                   | only the named actions | only the named actions                                    |
| Under whose name            | the person's, marked as their agent                                             | the same               | the key's                                                 |
| Works on another machine    | yes, while the stolen refresh token is the newest one                           | the same               | yes                                                       |
| Is the theft noticed        | when both sides refresh: a second use of a spent token revokes the grant        | the same               | no                                                        |
| Ends when                   | the grant or login ends, or the person revokes it on their account page (300 s) | the same               | it expires, up to 30 days, or an administrator revokes it |
| Ends when the person leaves | yes                                                                             | yes                    | no                                                        |

In every option they can also ask for more in the agent's name. The label on the page is whatever the asker wrote, so the
person must check the application, the scope and the code. No option lets the attacker approve: that takes the person's
login, and their passkey where one is asked.

Encryption to the agent's public key does not change this table. It protects the way through Control, which only option
C takes, and the private key sits in the process the attacker controls.

## Cost

An agent's own time. The basis is one day's work in this repository: a small PR took 30 to 45 minutes of work, a review 4
to 12 minutes, CI about 3 minutes. The numbers of B and C are a guess from their number of changed parts and may be off by
half. Time until a person reviews or approves is not counted.

| Option        | Active work                                   | Waiting                                                      | PRs |
| ------------- | --------------------------------------------- | ------------------------------------------------------------ | --- |
| A             | 30 min build + 15 min fixes = **45 min**      | 2 reviews × 10 + 3 CI runs × 3 + 10 for CPU ≈ **40 min**     | 1   |
| B, after A    | 90 min build + 30 min fixes = **2 h**         | 3 reviews × 10 + 4 CI runs × 3 + 20 for CPU ≈ **1 h**        | 1–2 |
| C, on its own | 150 min build + 45 min fixes = **3 h 15 min** | 4 reviews × 10 + 5 CI runs × 3 + 20 for CPU = **1 h 15 min** | 2–3 |

A needs a release of the CLI only. B needs a platform release and an upgrade of each installation, and C the same.

## What could be dropped

- **From A:** `agent call`. `login` could be the whole feature if the agent brought its own HTTP client, but then the access
  token has to be printed for it, and it ends up in the agent's conversation. So `call` stays and `logout` was dropped.
- **From B:** taking actions away on the page. The person then approves the list or refuses it.
- **From C:** the scope value.
- **All of it:** the grant works without the CLI. That costs nothing and leaves each agent to store and rotate its token,
  where one mistake revokes the grant.

## Not a way to get this

- **[Agent task keys](../specs/agent-task-keys.md)** reach Control's `/mcp`, not an application.
- **[Every application as an MCP server](../backlog/267-every-application-as-an-mcp-server.md)** is another client over the
  same exchange, and first needs a decision about data that reaches external models.
- **A role for the agent's own principal** (`request-grant`) gives a role to a principal that already has a credential. It
  delivers no key.

## Decided

1. **Is it enough that the agent holds all the person's rights within the scope?** No: B follows A.
2. **Does an agent have to work without its person, for example overnight on a server or in CI?** No, so C is not built.

## Open questions

1. **Is a 12-hour grant after an OIDC sign-in enough?** Default: yes. Raising the cap lengthens every OIDC login of the
   installation, not only agents' grants.
2. **Should new applications list `agent` from the start?** Default: no, each mount opts in, because the application's
   author knows which procedures need the person at the screen.
3. **Should a `read` grant at a protected environment take a passkey too?** Default: no, as ADR-0090 decided.
