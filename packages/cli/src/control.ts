// The `fabrika control` command area — the operator's non-browser client for the Delivery control
// plane ([ADR-0033](../../../docs/decisions/0033-operate-the-control-plane-from-the-cli.md)).
//
// It adds no server surface. Every verb is one procedure of `ControlRpcContract`, reached through the
// SAME typed client the console uses, so the two cannot drift. It loads no provider or installation
// package: the control API is provider-neutral, and `--provider` here only labels the envelope a
// registration carries.
//
// Output contract, matching `zops`: stdout carries DATA ONLY, progress and errors go to stderr, and
// `--json` prints the procedure's result verbatim so a caller never parses a table.

import { createRpcClient, type InferRpcClient, RpcError, type RpcFetch } from '@fabrika/app'
import {
	displayNameProblem,
	isCimdClientId,
	isOAuthResourceUri,
	type IssueKeyInput,
	type IssueKeyResult,
	MAX_KEY_LIFETIME_SECONDS,
	sha256Hex,
} from '@fabrika/auth-core'
import {
	APP_ENV_KINDS,
	APPROVAL_REQUESTED,
	type ApprovalRequestDto,
	approvalRequestedSchema,
	CONTROL_CLI_PRESETS,
	isFinalApprovalRequestState,
} from '@fabrika/control-contract'
import type {
	AppDto,
	AppEnvDto,
	AppEnvKind,
	AppSecretDto,
	ControlRpcContract,
	CreateApprovalRequestResponse,
	DeleteAppEnvResponse,
	DeploymentNamespaceDetailDto,
	DeploymentNamespaceDto,
	JsonValue,
	PlanDeploymentNamespaceRequest,
	PlanDeploymentNamespaceResponse,
	PutAppEnvRequest,
	PutAppSecretRequest,
	PutAppVarRequest,
	RegisterAppRequest,
	RegisterAppResponse,
	RunDto,
} from '@fabrika/control-contract'
import {
	type ExternalAppDto,
	IAM_ADMIN_GRANT_MAX_LIFETIME_SECONDS,
	IAM_ADMIN_OAUTH_SCOPE,
	type IamAdminRpcContract,
	isHttpsDocumentUrl,
	isOAuthIdentityAppId,
	isOAuthIdentityRoleKey,
	MAX_EXTERNAL_APP_CLIENTS,
	MAX_OAUTH_IDENTITY_ROLES,
	OAUTH_CLI_GRANT_MAX_LIFETIME_SECONDS,
	OAUTH_CLIENT_PROVIDERS,
	type OAuthClientDto,
	type PutExternalAppRequest,
	type PutOAuthClientRequest,
	recipientKeyThumbprint,
	type RecipientPublicKey,
	REQUESTED_KEY_JWE,
} from '@fabrika/iam-contract'
import { compactDecrypt, exportJWK, generateKeyPair } from 'jose'
import { z } from 'zod'
import {
	authorizeAdminDevice,
	authorizeDevice,
	controlOAuthBearer,
	type ControlOAuthDependencies,
	controlResourceFor,
	CREDENTIAL_HELPER_VARIABLE,
	defaultControlOAuthDependencies,
	iamAdminOAuthBearer,
	parseControlCliPreset,
	parseDeviceLifetime,
} from './control-oauth.js'
import { credentialOrigin, type OriginSource } from './credential-origin.js'
import { downloadBackupAsSqlite, downloadDump, DUMP_USAGE, dumpInput, dumpJson, dumpLine } from './dump.js'

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
	z.union([z.null(), z.string(), z.number(), z.boolean(), z.array(jsonValueSchema), z.record(jsonValueSchema)])
)
const manifestHeaderSchema = z.object({ manifestVersion: z.number().int().safe().positive() })
const issueKeyResultSchema = z.union([
	z.object({
		ok: z.literal(false),
		reason: z.enum(['missing_token', 'invalid_token', 'unknown_principal', 'disabled', 'not_allowed']).catch('not_allowed'),
	}),
	z.object({
		ok: z.literal(true),
		token: z.string(),
		id: z.string(),
		principalId: z.string().optional().catch(undefined),
	}).transform(({ principalId, ...result }) => ({ ...result, ...(principalId === undefined ? {} : { principalId }) })),
])

const USAGE = `fabrika control — operate the Delivery control plane

Usage:
  fabrika control auth device --preset=<read|deploy|operate|data|request|create|admin> [--app=<id>] [--lifetime=<1h|24h|7d>]
  fabrika control key issue --label=<name> --permissions=<a,b,c> --expires-in=<seconds> [--iam-url=<origin>]
  fabrika control apps list
  fabrika control apps get --app=<id>
  fabrika control apps delete --app=<id> --request [--wait]
  fabrika control apps environments list --app=<id>
  fabrika control apps environments put --provider=<name> --app=<id> --env=<name> --manifest=<path>
                           [--domain=<host>] [--public-origin=<url>] [--trigger-ref=<ref>] [--namespace=<id>]
                           [--cross-origin=<origin> ...] [--kind=standard|dev] [--wait]
  fabrika control apps environments suspend --app=<id> --env=<name> [--wait]
  fabrika control apps environments resume  --app=<id> --env=<name> [--wait]
  fabrika control apps environments delete --app=<id> --env=<name> [--request] [--wait]
  fabrika control apps variables list --app=<id>
  fabrika control apps variables put --app=<id> --name=<name> --value=<text> [--env=<name>] [--not-secret] [--request] [--wait]
  fabrika control apps variables delete --app=<id> --name=<name> [--env=<name>] [--request] [--wait]
  fabrika control apps secrets list --app=<id>
  fabrika control apps secrets put --app=<id> --name=<name> [--env=<name>] [--request] [--wait]    (the value on stdin)
  fabrika control apps secrets delete --app=<id> --name=<name> [--env=<name>] [--request] [--wait]
  fabrika control register --provider=<name> --app=<id> --repo=<url> --env=<name> --manifest=<path>
                           [--domain=<host>] [--public-origin=<url>] [--trigger-ref=<ref>]
                           [--namespace=<id>] [--installation-id=<n|none>] [--cross-origin=<origin> ...]
                           [--worker-dir=<path>]
                           [--variable=<name>=<value> ...] [--secrets-stdin] [--deploy=<commit sha>]
                           [--grant=<email>:<role>[:<dimension>=<value>] ...] [--wait]
  fabrika control namespaces list
  fabrika control namespaces get     --namespace=<id>
  fabrika control namespaces plan   --namespace=<id> --env=<name> --preset=<cheap|mid|full> [placement]
  fabrika control namespaces create --namespace=<id> --env=<name> --preset=<cheap|mid|full> [placement]
  fabrika control namespaces reconcile --namespace=<id>
  fabrika control namespaces update --namespace=<id> --proxy-source=current
  fabrika control namespaces remove --namespace=<id>
  fabrika control namespaces release-claims --namespace=<id> --app=<id> --env=<name>
  fabrika control deploy --app=<id> --env=<name> [--ref=<ref>] [--wait]
  fabrika control runs list [--app=<id>] [--env=<name>] [--limit=<n>]
  fabrika control runs get --run=<id>
  fabrika control runs log --run=<id>
  fabrika control requests get <id> [--wait]
  fabrika control access request-grant --app=<id> --env=<name> --principal=<id> --role=<role>
                           [--scope=<dimension>:<value>] --expires-in=<seconds> [--wait]
  fabrika control access request-key --app=<id> --action=<action> [--action=<action>…] --label=<text>
                           --expires-in=<seconds> --wait
  fabrika control access request-people --app=<id> --env=<name> --file=<changes.json> [--wait]
  fabrika control access request-policy --app=<id> --env=<name> --key=<key> --name=<text> [--description=<text>]
                           --action=<action> [--action=<action>…] [--wait]
  fabrika control access request-policy-deletion --app=<id> --env=<name> --key=<key> [--wait]
  fabrika control access request-tools --app=<id> --env=<name> --serve=<off|cli> [--wait]
  fabrika control access request-namespace --app=<id> --env=<name> --namespace=<id> --preset=<cheap|mid|full>
                           [placement] [--resource=<provider id>] [--wait]
  fabrika control access request-namespace-update --app=<id> --env=<name> --namespace=<id>
                           (--proxy-source=current | --postgres-type=<type> --postgres-profile=<profile>) [--wait]
  fabrika control access request-mail-rule --app=<id> --env=<name> --domain=<domain|*> --action=<pass|hold|drop|remove>
                           [--scope=*] [--wait]
  fabrika control access request-mail --app=<id> --env=<name> --message=<id> --action=<release|requeue> [--wait]
  fabrika control access request-alert --app=<id> --env=<name> --alert=<alert> --action=<on|off>
                           [--threshold=<events a minute>] [--wait]
  fabrika control access request-webhook --app=<id> --env=<name> [--webhook=<id>] [--alert=<alert>]
                           [--action=<on|off|remove>] [--address-stdin] [--wait]
  fabrika control access request-health-check --app=<id> --env=<name> [--check=<id>] [--path=<path>]
                           [--action=<on|off|remove>] [--interval=<seconds>] [--timeout=<seconds>] [--status=<code>]
                           [--failures=<n>] [--recoveries=<n>] [--stale-after=<seconds>] [--wait]
  fabrika control external-apps list | get <app> | put --file=<app.json> | delete <app>   [--iam-url=<origin>]
  fabrika control oauth-clients list | put --file=<client.json> | delete <client id>   [--iam-url=<origin>]
  fabrika control dump --store=<name> | --app=<id> --env=<name> [--backup=<id>]  --out=<file> [--fresh]

\`register\` CREATES an app and refuses a second one with the same id. Re-registering a changed
manifest — a new import document, or a new \`zerops.yaml\` of an app without a contract — is
\`apps environments put\`, which replaces one environment's envelopes and leaves the app row alone. A
contract app's deploy registers the \`zerops.yaml\` of its commit itself.

\`register\` with \`--variable\`, \`--secrets-stdin\` or \`--deploy\` asks a person for a new application in ONE request:
the registration, the variables and secrets of its environment, and the first deploy, in that order. They read the whole
of it on one page, the access that commit publishes included, and decide it once. It always waits for a person, whoever
asks and wherever, and needs \`access.request\` at the new application's id (\`auth device --preset=request --app=<id>\`);
the person who approves carries it out with their own rights. That right reads no namespace, so name \`--public-origin\`
yourself. \`--variable=<name>=<value>\` repeats. \`--secrets-stdin\`
reads one JSON object, \`{"<name>": "<value>"}\`, from STDIN, never from a flag; stderr prints each value's
fingerprint, computed here, which the page shows beside its length. \`--deploy\` takes a full 40-character commit SHA,
merged into the trigger ref (or the default branch) where the environment starts protected, and then every secret the
manifest declares must be in the request. \`--grant\` repeats and goes with \`--deploy\`: on approval the person IAM knows
by that address gains a role that commit's contract declares, in one value of its dimension for a membership role, as
given by the approver, who must administer the application in IAM. One request sets at most 10 variables, secrets and
roles together. stdout prints the request and the command exits 75; \`--wait\` follows it and
succeeds only when every step was done, the deploy started, not finished: \`runs list --app=<id>\` follows that. A step
that fails stops the rest and undoes nothing; \`requests get\` says what was done.

A manifest that publishes the app through the namespace proxy is routed by HOST, so \`--domain\` is
REQUIRED for it — on \`register\` and on \`apps environments put\` alike — and a registration without one is
refused before anything is created. \`namespaces get\` lists the hosts a \`zerops-subdomain\` namespace
serves and which of them are still free; a custom-domain namespace serves the domain you bound to its
proxy. A manifest with no proxy target needs no domain.

\`apps environments suspend\` takes an environment offline in an incident, such as a compromised or leaked application.
Behind a Zerops namespace proxy every request to it answers 503 once the republished proxy is live, which takes the
minutes of a proxy build; \`namespaces get\` follows it. A namespace pinned to an older proxy source is refused with the
re-pin to run first. On Cloudflare the environment's object goes into maintenance \`closed\`; one on Postgres through
Hyperdrive gets \`FABRIKA_SUSPENDED\` on its Worker instead, and the command returns once Cloudflare serves that version.
\`resume\` restores the routing it had, or on Cloudflare the maintenance mode it was in, or removes the switch. Neither
stops a Zerops service, nor revokes a key. Repeating either is a retry.

\`apps environments delete\` deletes an environment's registration: its settings, the keys and credentials the
platform handed it, its list of backups. Of what the provider holds it deletes only a credential the platform wrote
there: on Cloudflare, an environment on Postgres loses its Hyperdrive config, which holds the runtime role's password,
and only once its Workers are gone; while one still exists the delete is refused with the \`wrangler delete\` to run
first. The delete prints a \`removed\` line per resource it deleted and a \`kept\` line per one it left (the database's
schema and roles, which it never touches). It deletes no Worker and no service, and is refused while a deploy of the
environment holds it or still runs. On Zerops the environment reserves the
names of its services; the delete first asks the provider whether each one still exists, then releases the names and
deletes in one step, and prints one \`released\` line per name, then \`deleted\`. While any still exists it is refused,
naming it: delete it at the provider first. Only for an environment holding such names, a read-back that fails or a run
of the environment that is pending, running or waiting for approval refuses it too; nothing is released or deleted then.
A protected environment is deleted only by a person signed in to the console: a key or a device grant is refused.
\`--request\` asks a person to delete it instead, whatever its protection; that needs \`access.request\` or \`app.manage\` at the app. They
see what goes, what stays at the provider and what nothing can restore or erase afterwards, and confirm it with a
passkey. The request is refused when it is asked while a name the environment reserves still exists at the provider,
while a deploy run has not ended and an environment that goes with it reserves one, while a Worker of an environment on
Postgres on Cloudflare still exists, while a workspace sandbox or, for an application, a namespace of its own needs
it, and in the first 10 seconds after a registration. A Worker without Postgres is not looked for, and keeps running.

\`apps delete --request\` asks the same for an application with every environment it has. There is no direct form here:
without \`--request\` it is refused.

A variable's value is stored and printed in clear, so \`apps variables put\` refuses one that looks like a
credential (by its name, such as \`*_TOKEN\` or \`*_PASSWORD\`, or by its value) and names \`apps secrets put\` instead.
\`--not-secret\` stores it anyway, for a value you have checked is not one. A secret's value is write-only: \`apps secrets put\`
reads it from STDIN, never from a flag, so it reaches neither shell history nor a process listing, and
one trailing newline is dropped. No command prints it back; \`apps secrets list\` shows names, scope and
storage only. Generate one in the pipe:

  openssl rand -base64 32 | fabrika control apps secrets put --app=<id> --name=<name>

\`--public-origin\` is where IAM may return a signed-in person: without one, sign-in to the environment is
refused. When \`register\` is given none and the namespace lists \`--domain\` among its hosts, it sets
\`https://<domain>\` and says so on stderr. A custom domain needs the flag.

\`--cross-origin\` names an origin whose pages may call the environment's cross-origin endpoints (ADR-0022), and
repeats: the flags given are the environment's whole list. Each is an exact origin with a literal host
(\`https://app.example.com\`; \`http://\` only for a local one), never the environment's own domain, at most 16.
\`apps environments put\` without the flag keeps the stored list, and a lone empty \`--cross-origin=\` clears it.
On Zerops the change reaches the namespace proxy at once; on Cloudflare the next deploy of the environment
applies it.

\`--installation-id\` has three states: omitted resolves the installation from the repository owner's
connected GitHub App, \`none\` registers an anonymous PUBLIC repository source, and a number names one
installation outright. With \`none\`, control reads the repository once without a token and refuses one
GitHub hides: a private repository needs the GitHub App connected in the console first.

\`--trigger-ref\` is the git ref whose push deploys the environment; without it the environment deploys only
on \`deploy\`. A bare name is a branch: \`--trigger-ref=deploy/prod\` is stored as \`refs/heads/deploy/prod\`.
A full ref is kept as given: \`refs/heads/<branch>\`, \`refs/tags/<tag>\`, or a \`*\` glob such as
\`refs/tags/v*\`, which deploys every matching tag. A tag always needs the \`refs/tags/\` form. Each
environment of an app needs its own trigger ref. Branches named \`fabrika/…\` are reserved for MCP
workspaces and are never a trigger ref.

\`deploy\` of a protected environment with \`FABRIKA_CONTROL_KEY\` or a device grant is a request a person approves:
it needs \`--ref=<40-character commit SHA>\`, which has no default there, of a commit merged into the environment's
trigger ref (or the default branch when it has none), and stderr prints the console link the person opens.
\`--wait\` follows the run until it succeeds or fails, approval being one step on the way, and prints its final
row; a refusal or an expiry says so on stderr.

\`requests get\` reads one approval request: a change an agent or a key asked a person to approve, by the id its
creation answered. stderr prints the console link while it waits, and why it did not run once it failed, went stale or
expired. \`--wait\` reads it again until it is refused, expired, executed, failed or stale, and prints its final row;
once a person decided it, it stops with an error after 40 minutes without an outcome.

\`--request\` on \`apps secrets put|delete\` and \`apps variables put|delete\` does not make the change: it asks a person
to approve it. Every other verb refuses it. Control stores the request, inert, and stderr prints the console link the person opens; for a secret it
also prints the value's fingerprint (the first 8 hex characters of its SHA-256, computed here), which the page shows
beside the value's length, so the person can tell it is the value you sent; when Control's answer names another
fingerprint, the command fails and says to refuse the request. Control seals the value and stores only that. stdout
prints the request's id, state and link; \`--wait\` follows it as \`requests get --wait\` does. Without \`--env\` the request
is for every environment of the app, and every protected one judges it. A secret the provider keeps (a Zerops
environment) is requested for one \`--env\`.

\`access request-grant\` asks a person to give a principal (this agent's own, or another) one role of an application
environment. It needs \`access.request\` at the app (\`auth device --preset=request\`), the role must be one the environment's approved contract declares,
a membership role takes \`--scope\` with a value of its dimension, and \`--expires-in\` is at most 30 days. An IAM
administrator of the application approves it at the console link stderr prints; the grant is then theirs, and where
the application's grants wait for approval, IAM holds it for a second administrator. An environment that does not gate
an agent's grants (not protected, or \`agent-grants\` off) refuses it: there is nothing to approve there. stdout prints
the request's id, state and link; \`--wait\` follows it as \`requests get --wait\` does.

Without \`--request\`, a write by \`FABRIKA_CONTROL_KEY\` or a device grant on a protected environment meets that
environment's approval policy (ADR-0083): \`apps secrets\` and \`apps variables\` are \`secrets\` and \`variables\` writes,
\`apps environments put\` is a \`registry\` write, and \`apps environments suspend|resume\` are \`data\` writes.
A category set to \`off\` applies the write; \`refuse\` refuses it; \`person\` does not make the change but stores it as a
request, exactly as \`--request\` does: stdout prints its id, state and link, stderr the fingerprint of a secret, and the
command exits 75. Hand the person the link; nothing changes until they approve it. \`--wait\` follows the request
instead, and succeeds only when it executed.

\`access request-key\` asks a person for a key holding exact Control actions at one application (each \`--action\`, no
wildcard), for someone other than this agent, expiring in at most 30 days. It needs \`access.request\` at the app, and
the protected environments' \`credentialCeiling\` decides whether the key may hold actions this agent does not: under
\`requester\`, the default, a \`request\` grant asks only for a key of the actions it holds, which is \`access.request\` alone. It
makes a key pair in memory, sends only the public key, and prints on stderr the console link and the public key's
thumbprint, which the page shows: an IAM installation administrator checks it there and approves with a passkey. IAM
encrypts the key to that public key, and Control hands it out once. \`--wait\` is required: the private key never leaves
this process, so the key cannot be fetched later; the command waits for the decision, fetches the key, decrypts it, and
prints it once on stdout. A request that issues no key (refused, expired, failed) fails with why.

\`access request-people\` asks a person to change who holds what in one application environment, in ONE request: people
are invited, their accounts changed, roles given, changed and removed, and links mailed, in that order. It needs \`access.request\` at the
app and always waits for a person, whatever the environment's modes. \`--file\` is a JSON object with any of these lists,
people named by their address:
  "invite":   [{"email": "a@example.com", "affiliation": "internal|external", "emailSignIn": true}]
  "accounts": [{"email": "a@example.com", "to": "enabled|disabled|internal"}]
  "give":     [{"email": "a@example.com", "role": "editor", "scope": {"type": "workspace", "value": "ws-1"}, "expiresAt": 1900000000}]
  "change":   [{"email": "a@example.com", "role": "editor", "to": {"role": "viewer"}}]
  "remove":   [{"email": "a@example.com", "role": "editor"}]
  "mail":     [{"email": "a@example.com", "link": "password|sign-in"}]
Without \`scope\` a role is application-wide, and without \`expiresAt\` (Unix seconds) it has no end: what a \`change\` leaves
out of \`to\` is gone. A \`remove\` without \`role\` takes everything the person holds in the environment. An account's change
reaches every application, so only an installation administrator approves one. An invited person signs in by an e-mailed link only
with \`emailSignIn\`. A \`mail\` sends the person, and nobody else, a link to set their first password or to sign in with; they
must hold a role in the environment once the other steps are done, and a mail that was not confirmed fails the request and
is never sent again by itself. One request carries at most 8 entries, or 5 removals; send more as several. The person who approves
carries it out with their own rights, and cannot give what they do not hold. stdout prints the request's id, state and link;
\`--wait\` follows it instead and prints what \`requests get --wait\` does.

\`access request-policy\` asks a person to set one named policy of IAM at an application environment: a role of chosen
actions that people and keys there can be given. \`--action\` repeats and names everything the policy allows, each an exact
action the approved contract declares; what an existing policy of that \`--key\` allows beside them is gone once it is
approved, and so is its description without \`--description\`. It needs \`access.request\` at the app, and only an
installation administrator decides it. Asking does not say whether a policy of that key is there; how an approved
request ended may.
\`access request-policy-deletion\` asks the same way for the policy of a \`--key\` to be deleted: who holds it loses what it
allows, and the person confirms it with a passkey.
\`access request-tools\` asks that an environment serve its application's MCP tools to the agents people sign in
(\`--serve=cli\`), or to nobody (\`--serve=off\`). It needs \`access.request\` at the app, or \`access.approve\`
for the whole installation, and only a person in the console who holds the latter approves it.
\`access request-namespace\` asks for a deployment namespace for an environment of an application, neither of which need
exist yet, with the placement options below (\`--exclusive-app\` only as the same \`--app\`, which then must exist); \`--resource\` takes over what
exists at the provider under that id (on Zerops a project, whose name \`--project\` gives) instead of creating it. \`access request-namespace-update\`
asks for a change of the one the environment is in: its proxy source, or the profile of its shared PostgreSQL. Both need
\`access.request\` at the app, or a global \`namespace.manage\`, and a person who holds the latter beside \`access.approve\` approves. Every application
in the namespace counts: the strictest approval settings among them decide. A request that is done means the provider
started; creating takes minutes.
\`access request-mail-rule\` asks for a rule of what happens to an environment's mail to one recipient domain, or to any
(\`*\`): \`pass\`, \`hold\`, \`drop\`, or \`remove\` of the rule. \`--scope=*\` asks for the rule of every application
of the installation and takes a global \`access.request\` or \`mail.manage\`. \`access request-mail\` asks that one held message of the environment
be sent, or one that failed, or whose outcome is unknown where the transport recognises a repeat, be sent again. A person
with \`access.approve\` and a global \`mail.manage\` approves, and about a message one who holds \`mail.read\` at the app too.
\`access request-alert\` asks that Operations report one thing about an environment or stop reporting it: \`new_issue\`,
\`regression\`, \`spike\` (with \`--threshold\`, the events a minute that count as one), \`failed_check\`, \`recovery\` (of a health
check) or \`unhealthy_telemetry\`. \`access request-webhook\` asks where one of these is sent: without
\`--webhook\` a new webhook, which needs \`--alert\` and \`--address-stdin\`; with it a change of the one of that id, or its removal, which
Operations refuses once a message was queued for it (turn it off instead). \`--address-stdin\` reads the address from stdin and it has no
flag, since it often holds a token: the person sees its host, length and fingerprint, and the command prints the same fingerprint.
\`access request-health-check\` asks for an HTTP check of a path of the environment: without \`--check\` a new one, which needs
\`--path\` (every 60 s, 5 s to answer, status 200, unless told otherwise); with it a change or removal of the one of that id. What a change does
not name stays as it is. The console's Operations pages show the ids of webhooks and checks, and \`fabrika operations health
--json\` those of checks. All three need \`access.request\` at the app, and a person with \`access.approve\` and
\`operations.manage\` approves.

Namespace placement options, each defaulting to what the preset would choose:

  --project=<name>                  the provider project the namespace owns; on Zerops the default is
                                    fabrika-<env>-<namespace id>, beside the installation's fabrika-<env>; with
                                    \`--resource\`, the project's own name, by default the namespace id
  --core-package=<LIGHT|SERIOUS>    defaults to LIGHT on every environment, \`prod\` included (ADR-0038).
                                    SERIOUS is a deliberate choice: a project cannot be downgraded again
  --public-access=<custom-domain|zerops-subdomain>
  --exclusive-app=<id>              required by, and only by, the \`full\` preset
  --postgres-type=<type>            the \`cheap\` preset's shared PostgreSQL; on Zerops postgresql:single@18
                                    (default) or postgresql:ha@18, which keeps its data through a node loss.
                                    Fixed once created
  --postgres-profile=<profile>      its profile, given together with --postgres-type: oltp-hobby for single,
                                    oltp-staging (about $11) or oltp-production (about $72) for HA

\`namespaces plan\` is a preview and changes nothing. It prints one \`<path>\\t<value>\` row per field of
the plan, keyed by its path in \`--json\`; a multi-line value such as the proxy's descriptor file is shown
by size only. \`namespaces create\` commits that exact plan — the
same two steps the console's form takes — and returns as soon as the placement is recorded: provisioning
runs behind the control queue and takes minutes, so the state comes back \`pending\`. Follow it with
\`namespaces get\` or \`namespaces list\`; nothing needs to stay connected. \`namespaces remove\` frees the id
of a placement no application is registered in. It deletes nothing at the provider and prints, on stderr,
the provider resources it stopped tracking. \`namespaces update --proxy-source=current\` re-pins a placement's
proxy to the source this control plane deploys new placements from — a placement keeps the one it was created
with until you do — and queues the reconcile that rebuilds the proxy from it; a \`failed\` placement accepts it.

\`namespaces release-claims\` frees the resource names one app environment holds in a placement. Delete those
resources at the provider first: the release reads each one back and refuses, naming it, while any still exists.
It prints one released key per line. \`apps environments delete\` (and deleting the app in the console) does the same
release by itself, under the delete's own permission, so this is needed only to free the names of an environment that
stays.

${DUMP_USAGE}

Every command accepts --json, which prints the procedure's result verbatim.

The control origin is not a credential and takes either form:

  --url=<origin>                    FABRIKA_CONTROL_URL

Credentials are read from the ENVIRONMENT ONLY and have no flag, so they cannot reach a CI log or a
process listing. One of:

  FABRIKA_CONTROL_KEY               a machine \`px_\` credential for the control app; it wins when both are set
  FABRIKA_CONTROL_CREDENTIAL_HELPER a command with \`get\` and \`store\` that holds the refresh token of a
                                    \`control auth device\` grant (below)

\`auth device\` asks IAM for a grant a person approves in the browser (RFC 8628). It prints the page and the
code on stderr and waits; the person signs in, checks the code, and picks how long the grant lasts (an hour, a
day or a week). \`--lifetime\` asks for one of those (\`1h\`, \`24h\` or \`7d\`; \`1h\` alone for \`admin\`): the page
preselects it and offers nothing longer, so the person may only shorten it. The grant holds the preset's
actions at one application, never more than that person may:

  read      deploy.read, data.read, operations.read
  deploy    read, and deploy.trigger
  operate   deploy, secret.manage, app.manage and operations.triage
  data      data.read and data.manage: the \`fabrika env\` writes (maintenance, restore, recover,
            relocate-files, move-into-jurisdiction, import, backups schedule); a protected environment's
            \`data\` category may still wait for a person
  request   access.request: \`access request-grant\`, \`request-people\`, \`request-policy\`, \`request-policy-deletion\`,
            \`request-tools\`, \`request-namespace\`, \`request-namespace-update\`, \`request-mail-rule\`, \`request-mail\`, \`request-alert\`, \`request-webhook\`,
            \`request-health-check\` and \`request-key\` ask a person, as do \`apps delete\` and \`apps environments delete\` with \`--request\` and
            \`register\` stored as a request; nothing else
  create    app.manage wherever the person holds it, with no --app: it also changes and deletes apps
  admin     iam.admin on IAM's administration API, with no --app, for one hour at most: the whole installation's
            identity and access; \`external-apps\` uses it (below), and every call it makes is recorded with the grant

The refresh token goes to the helper and nowhere else: the helper runs as \`sh -c '<helper> get|store'\`,
reads \`origin=<origin>\` (the console's, or IAM's for \`admin\`; for \`store\` also \`refresh_token=<token>\`) on stdin, and \`get\` prints
\`refresh_token=<token>\`, or nothing. Every call then trades it for a short-lived access token, and IAM
rotates it each time; a lock under $XDG_CACHE_HOME/fabrika (~/.cache/fabrika when unset) serializes that
between processes on this machine. If a refresh's answer is lost, the stored token is spent and the next
call says to run \`auth device\` again.

\`key issue\` mints that credential and therefore authenticates differently — it presents the
installation's IAM RPC key as transport authentication and its provisioning key as the ISSUING
credential. Every key expires: \`--expires-in\` is required and at most 2592000 (30 days). Both
credentials are read from the environment only:

  FABRIKA_IAM_RPC_URL               required   IAM's PUBLIC origin, or --iam-url
  FABRIKA_IAM_RPC_KEY               required   the installation's IAM RPC key
  FABRIKA_IAM_PROVISIONING_KEY      required   the installation's seeded \`px_\` provisioning key
  FABRIKA_CONTROL_APP_ID            optional   the control app's IAM id (default \`vozka\`)

The PUBLIC origin is the \`https://\` address the installation answers on — the one \`platform admin\`
and \`platform init\` print in their closing block, and the value \`FABRIKA_IAM_ISSUER\` holds on the
control service. It is NOT the private hostname the services use between themselves: \`http://iam:3000\`
resolves inside the provider's project and nowhere else, so from here it only ever fails to connect.

\`external-apps\` and \`oauth-clients\` manage the OAuth clients IAM serves (ADR-0089). They call IAM's admin API
with two of the variables \`key issue\` reads, and nothing else: FABRIKA_IAM_RPC_URL (or --iam-url), IAM's PUBLIC origin,
and FABRIKA_IAM_PROVISIONING_KEY, the bearer. Without the key, \`external-apps\` uses the \`auth device --preset=admin\`
grant FABRIKA_CONTROL_CREDENTIAL_HELPER holds, and so does \`oauth-clients list\`; IAM takes only the key for
\`oauth-clients put\` and \`delete\`. An external application is an application outside this installation that
signs people in through IAM; \`put\` replaces it whole from a file (record, roles and clients) and is idempotent:

  {
    "app": "ops-tool",
    "name": "Ops tool",
    "resource": "https://ops.example.com",
    "roles": [{ "key": "viewer", "name": "Viewer" }],
    "clients": [{ "clientId": "https://ops.example.com/oauth/client.json",
                  "redirectUris": ["https://ops.example.com/oauth/callback"], "metadataUrl": null }]
  }

\`roles\` null or left out: every active user of the installation signs in. \`get\` prints the same file, ready to edit
and put back. Removing a client, changing the resource or deleting the application revokes the sign-ins through it.
\`oauth-clients put\` writes an MCP authoring client, whose tokens reach the console's /mcp:

  { "clientId": "https://claude.ai/oauth/mcp-oauth-client-metadata", "label": "claude",
    "redirectUris": ["https://claude.ai/api/mcp/auth_callback"] }

\`label\` is claude, chatgpt or external. A client of an external application is written only through
\`external-apps put\`, and \`oauth-clients\` refuses it. \`put\` checks the file before anything is sent.
The console registers external applications too, under Access → External applications.

Connecting a GitHub source is NOT here and will not be: App creation is a browser flow whose
authorization requires a human principal (ADR-0029). Use Settings → Source in the console.
`

const DEFAULT_CONTROL_APP_ID = 'vozka'

interface Flags {
	readonly values: ReadonlyMap<string, string>
	/** Every value of every option, in order; `values` keeps the last. Only a repeatable option reads it. */
	readonly repeated: ReadonlyMap<string, readonly string[]>
	readonly json: boolean
	/** `--not-secret`: `apps variables put` stores a value that looks like a credential. */
	readonly notSecret: boolean
	readonly secretsStdin: boolean
	/** `--address-stdin`: `access request-webhook` reads the webhook's address from stdin. */
	readonly addressStdin: boolean
	/**
	 * `--wait`: `deploy` follows the run until it succeeds or fails; `requests get`, `--request` and a write Control stores as
	 * a request follow the request until it settles.
	 */
	readonly wait: boolean
	/** `--request`: a secret or variable write asks a person to approve it instead of making it (ADR-0083 §8). */
	readonly request: boolean
	/** `--fresh`: `dump` takes a backup first instead of downloading the newest stored one. */
	readonly fresh: boolean
	readonly positional: readonly string[]
}

const BARE_FLAGS: ReadonlySet<string> = new Set(['json', 'not-secret', 'wait', 'request', 'fresh'])

/**
 * Split `--key=value` options from positional words; `--json` is the one flag every verb shares, `--not-secret`, `--wait`,
 * `--request` and `--fresh` the other bare ones.
 */
export const parseControlFlags = (argv: readonly string[]): Flags => {
	const values = new Map<string, string>()
	const repeated = new Map<string, string[]>()
	const positional: string[] = []
	let json = false
	let notSecret = false
	let secretsStdin = false
	let addressStdin = false
	let wait = false
	let request = false
	let fresh = false
	for (const arg of argv) {
		if (arg === '--json') {
			json = true
		} else if (arg === '--not-secret') {
			notSecret = true
		} else if (arg === '--secrets-stdin') {
			secretsStdin = true
		} else if (arg === '--address-stdin') {
			addressStdin = true
		} else if (arg === '--wait') {
			wait = true
		} else if (arg === '--request') {
			request = true
		} else if (arg === '--fresh') {
			fresh = true
		} else if (arg.startsWith('--')) {
			const eq = arg.indexOf('=')
			if (eq === -1) {
				throw new Error(`Option ${arg} needs a value: ${arg}=<value>`)
			}
			const name = arg.slice(2, eq)
			const value = arg.slice(eq + 1)
			if (name === 'secrets-stdin') throw new Error('Option --secrets-stdin takes no value: the secrets are read from stdin')
			if (name === 'address-stdin') throw new Error('Option --address-stdin takes no value: the address is read from stdin')
			// Passed over, `--request=true` would make the change directly.
			if (BARE_FLAGS.has(name)) throw new Error(`Option --${name} takes no value`)
			values.set(name, value)
			repeated.set(name, [...(repeated.get(name) ?? []), value])
		} else {
			positional.push(arg)
		}
	}
	return { values, repeated, json, notSecret, secretsStdin, addressStdin, wait, request, fresh, positional }
}

const required = (flags: Flags, name: string): string => {
	const value = flags.values.get(name)
	if (value === undefined || value === '') {
		throw new Error(`--${name} is required`)
	}
	return value
}

const optional = (flags: Flags, name: string): string | undefined => {
	const value = flags.values.get(name)
	return value === undefined || value === '' ? undefined : value
}

/**
 * `--cross-origin=<origin>`, repeatable: the environment's whole list. Omitted keeps the stored list on
 * `apps environments put`; a lone empty `--cross-origin=` sends an empty list, which clears it.
 */
const crossOrigins = (flags: Flags): string[] | undefined => {
	const given = flags.repeated.get('cross-origin')
	if (given === undefined) return undefined
	if (given.length === 1 && given[0] === '') return []
	if (given.includes('')) {
		throw new Error('An empty --cross-origin= clears the list and takes no other --cross-origin')
	}
	return [...given]
}

const positiveInteger = (raw: string, name: string): number => {
	const parsed = Number(raw)
	if (!Number.isSafeInteger(parsed) || parsed <= 0) {
		throw new Error(`--${name} must be a positive integer`)
	}
	return parsed
}

const secret = (variable: string, env: Readonly<Record<string, string | undefined>>): string => {
	const value = env[variable]
	if (value === undefined || value.trim() === '') {
		throw new Error(`${variable} is required (environment only — it has no flag).`)
	}
	return value.trim()
}

/** The console's client with a bearer instead of a cookie, and no SSO bounce: there is no browser to send. */
export type ControlClient = InferRpcClient<ControlRpcContract>

const CONTROL_ORIGIN: OriginSource = { label: 'Control', flag: 'url', variable: 'FABRIKA_CONTROL_URL' }

const IAM_ORIGIN: OriginSource = {
	label: 'IAM',
	flag: 'iam-url',
	variable: 'FABRIKA_IAM_RPC_URL',
	hint: "It is IAM's PUBLIC https origin (control's FABRIKA_IAM_ISSUER): a private hostname such as `http://iam:3000` answers only "
		+ "inside the provider's project, never from this machine.",
}

const KEY_LABEL = '[FABRIKA_CONTROL_KEY]'

/** `text` with the control key cut out: every diagnostic of an area that holds the key passes through it. */
export const withoutControlKey = (text: string, env: Readonly<Record<string, string | undefined>>): string => {
	const key = env['FABRIKA_CONTROL_KEY']?.trim()
	return key === undefined || key === '' ? text : text.replaceAll(key, KEY_LABEL)
}

/** Whether a JSON body holds `key`, also behind JSON escapes, which a plain search of the text would miss. */
export const carriesKey = (text: string, key: string): boolean => {
	if (text.includes(key)) return true
	try {
		return JSON.stringify(JSON.parse(text)).includes(JSON.stringify(key).slice(1, -1))
	} catch {
		return false
	}
}

/**
 * A JSON answer that carries the key is dropped whole, so no row, `--json` output or error can repeat it. Any other
 * body passes: the RPC client reports a non-JSON answer by its status alone.
 */
export const withoutEchoedKey = async (
	response: Response,
	key: string,
	source: { readonly service: string; readonly label: string } = { service: 'Control', label: KEY_LABEL },
): Promise<Response> => {
	if (!(response.headers.get('content-type') ?? '').includes('application/json')) return response
	const text = await response.text()
	if (carriesKey(text, key)) {
		return Response.json({ error: { type: 'transport', message: `${source.service}'s answer carried ${source.label}; it was dropped` } }, {
			status: 502,
		})
	}
	return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers })
}

/** Control's origin and the fetch that carries the Control credential to it. */
export interface ControlTransport {
	readonly origin: string
	readonly fetch: RpcFetch
	/** The credential is a person's device grant, not FABRIKA_CONTROL_KEY. */
	readonly grant: boolean
}

/** Neither credential is set; both are read from the environment only. */
export const MISSING_CONTROL_CREDENTIAL = `FABRIKA_CONTROL_KEY is required (environment only — it has no flag), or ${CREDENTIAL_HELPER_VARIABLE} `
	+ 'after `fabrika control auth device`.'

/**
 * The bearer for one request: FABRIKA_CONTROL_KEY when it is set, else an access token for the resource the request
 * calls, refreshed through the grant the credential helper holds.
 */
const controlBearer = (
	origin: string,
	env: Readonly<Record<string, string | undefined>>,
	send: RpcFetch,
	oauth: ControlOAuthDependencies | undefined,
): (input: RequestInfo | URL) => Promise<string> => {
	const key = env['FABRIKA_CONTROL_KEY']?.trim()
	if (key !== undefined && key !== '') return () => Promise.resolve(key)
	const helper = env[CREDENTIAL_HELPER_VARIABLE]?.trim()
	if (helper === undefined || helper === '') throw new Error(MISSING_CONTROL_CREDENTIAL)
	const bearer = controlOAuthBearer(origin, oauth ?? defaultControlOAuthDependencies(helper, env, send))
	return (input) => bearer(controlResourceFor(origin, input))
}

/**
 * The origin from `url` or FABRIKA_CONTROL_URL, the credential from the environment only, no redirect followed. Every
 * client of the console's origin is built on it.
 */
export const controlTransport = (
	url: string | undefined,
	env: Readonly<Record<string, string | undefined>>,
	send: RpcFetch = fetch,
	oauth?: ControlOAuthDependencies,
): ControlTransport => {
	const origin = credentialOrigin(url ?? env['FABRIKA_CONTROL_URL'], CONTROL_ORIGIN)
	const bearer = controlBearer(origin, env, send, oauth)
	return {
		origin,
		grant: (env['FABRIKA_CONTROL_KEY']?.trim() ?? '') === '',
		fetch: async (input, init) => {
			let token: string
			try {
				token = await bearer(input)
			} catch (error) {
				// The RPC client reads a rejected fetch as "Network request failed"; this answer keeps the reason.
				const message = error instanceof Error ? error.message : 'the Control credential could not be obtained'
				return Response.json({ error: { type: 'credential', message } }, { status: 401 })
			}
			const headers = new Headers(init?.headers)
			headers.set('authorization', `Bearer ${token}`)
			// A redirect would carry the bearer to wherever it points.
			return await withoutEchoedKey(await send(input, { ...init, headers, redirect: 'manual' }), token)
		},
	}
}

/** The one client of Control that `fabrika control`, `fabrika env` and `fabrika operations` share. */
export const connectControl = (
	url: string | undefined,
	env: Readonly<Record<string, string | undefined>>,
	oauth?: ControlOAuthDependencies,
): ControlClient => {
	const transport = controlTransport(url, env, fetch, oauth)
	return createRpcClient<ControlRpcContract>({ baseUrl: `${transport.origin}/api/rpc`, fetch: transport.fetch })
}

const controlClient = (flags: Flags, env: Readonly<Record<string, string | undefined>>): ControlClient => connectControl(flags.values.get('url'), env)

const readJsonFile = async (path: string): Promise<JsonValue> => {
	const file = Bun.file(path)
	if (!(await file.exists())) {
		throw new Error(`No such file: ${path}`)
	}
	return parseJsonText(await file.text(), path)
}

/** `label` names the source in errors: a file path, or what produced an in-memory manifest. */
const parseJsonText = (text: string, label: string): JsonValue => {
	try {
		const parsed: unknown = JSON.parse(text)
		const result = jsonValueSchema.safeParse(parsed)
		if (!result.success) throw new Error(`${label} contains a value JSON cannot carry`)
		return result.data
	} catch (error) {
		throw error instanceof SyntaxError ? new Error(`${label} is not valid JSON`) : error
	}
}

const emit = (flags: Pick<Flags, 'json'>, result: unknown, render: () => string): void => {
	console.info(flags.json ? JSON.stringify(result, null, 2) : render())
}

/** A list prints one row per item; an empty one says so on stderr, so stdout stays data and a human still gets an answer. */
const emitList = <Item>(flags: Flags, result: { readonly items: readonly Item[] }, row: (item: Item) => string, empty: string): void => {
	if (!flags.json && result.items.length === 0) {
		console.warn(empty)
		return
	}
	emit(flags, result, () => result.items.map(row).join('\n'))
}

/** `fabrika app build` writes `manifestVersion`; it is the version the provider's artifact codec accepts. */
const manifestVersion = (manifest: JsonValue, path: string): number => {
	const result = manifestHeaderSchema.safeParse(manifest)
	if (!result.success) {
		throw new Error(`${path} declares no manifestVersion — run \`fabrika app build\` to produce one`)
	}
	return result.data.manifestVersion
}

const appLine = (app: AppDto): string => `${app.id}\t${app.repoUrl}\t${app.defaultBranch}`

const runLine = (run: RunDto): string => `${run.id}\t${run.appId}\t${run.env}\t${run.status}\t${run.ref}`

/**
 * The one `key issue` failure whose cause is almost always the address itself.
 *
 * `fetch` rejects only when the request never completed, so this reports what could not be reached and the mistake that
 * produces it. The cause object may quote anything, so only its short error code is.
 */
const unreachableIam = (origin: string, cause: unknown): string => {
	const code = typeof cause === 'object' && cause !== null ? Reflect.get(cause, 'code') : undefined
	const reason = typeof code === 'string' && code !== '' && code.length <= 40 ? code : 'the connection failed'
	return `IAM could not be reached at ${origin} (${reason}). ${IAM_ORIGIN.hint}`
}

const runKeyIssue = async (flags: Flags, env: Readonly<Record<string, string | undefined>>): Promise<void> => {
	const permissions = required(flags, 'permissions').split(',').map((entry) => entry.trim()).filter((entry) => entry !== '')
	if (permissions.length === 0) {
		throw new Error('--permissions needs at least one action')
	}
	const expiresIn = positiveInteger(required(flags, 'expires-in'), 'expires-in')
	if (expiresIn > MAX_KEY_LIFETIME_SECONDS) {
		throw new Error(`--expires-in must be at most ${MAX_KEY_LIFETIME_SECONDS} seconds (30 days): IAM issues no longer-lived key`)
	}
	const body: IssueKeyInput = {
		app: env['FABRIKA_CONTROL_APP_ID']?.trim() || DEFAULT_CONTROL_APP_ID,
		credential: secret('FABRIKA_IAM_PROVISIONING_KEY', env),
		requestId: crypto.randomUUID(),
		service: { label: required(flags, 'label'), permissions },
		label: required(flags, 'label'),
		expiresAt: Math.floor(Date.now() / 1000) + expiresIn,
	}
	const base = credentialOrigin(flags.values.get('iam-url') ?? env['FABRIKA_IAM_RPC_URL'], IAM_ORIGIN)
	const response = await fetch(`${base}/rpc/issueKey`, {
		method: 'POST',
		headers: { authorization: `Bearer ${secret('FABRIKA_IAM_RPC_KEY', env)}`, 'content-type': 'application/json' },
		body: JSON.stringify(body),
		// A followed 307/308 would re-send the provisioning key to wherever it points.
		redirect: 'manual',
	}).catch((cause: unknown) => {
		throw new Error(unreachableIam(base, cause))
	})
	if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
		throw new Error(`IAM answered with a redirect (HTTP ${response.status}), which is not followed. ${IAM_ORIGIN.hint}`)
	}
	if (!response.ok) {
		// The body can quote what came off the wire, so report the status and nothing else.
		throw new Error(`IAM refused the issue request: HTTP ${response.status}`)
	}
	const result: unknown = await response.json()
	const outcome = decodeIssueKeyResult(result)
	if (!outcome.ok) {
		throw new Error(`IAM denied the issue request: ${outcome.reason}`)
	}
	// The token is the command's DATA and goes to stdout alone; the handles a caller needs in order to
	// revoke it later go to stderr, so `--quiet`-style capture gets the credential and nothing else.
	console.error(`credential ${outcome.id}${outcome.principalId === undefined ? '' : `, principal ${outcome.principalId}`}`)
	console.info(flags.json ? JSON.stringify(outcome, null, 2) : outcome.token)
}

const APP_ID = /^[a-z0-9][a-z0-9-]*$/

/** `auth device`: the device grant for one preset, stored through the credential helper; nothing goes to stdout. */
const runAuthDevice = async (flags: Flags, env: Readonly<Record<string, string | undefined>>): Promise<void> => {
	const origin = credentialOrigin(flags.values.get('url') ?? env['FABRIKA_CONTROL_URL'], CONTROL_ORIGIN)
	const raw = required(flags, 'preset')
	const app = optional(flags, 'app')
	const admin = raw === IAM_ADMIN_OAUTH_SCOPE
	const preset = admin ? null : parseControlCliPreset(raw)
	if (!admin && preset === null) throw new Error(`--preset must be one of ${[...CONTROL_CLI_PRESETS, IAM_ADMIN_OAUTH_SCOPE].join(', ')}`)
	if (admin && app !== undefined) throw new Error('--preset=admin administers the whole installation, and takes no --app')
	if (preset === 'create' && app !== undefined) throw new Error('--preset=create holds its action wherever you may, and takes no --app')
	if (preset !== null && preset !== 'create' && (app === undefined || !APP_ID.test(app))) {
		throw new Error(`--preset=${preset} needs --app=<application id>`)
	}
	// Read raw, not through `optional`: an empty `--lifetime=` (an unset shell variable) is refused, not dropped.
	const rawLifetime = flags.values.get('lifetime')
	const lifetime = rawLifetime === undefined
		? undefined
		: parseDeviceLifetime(rawLifetime, admin ? IAM_ADMIN_GRANT_MAX_LIFETIME_SECONDS : OAUTH_CLI_GRANT_MAX_LIFETIME_SECONDS)
	const helper = env[CREDENTIAL_HELPER_VARIABLE]?.trim()
	if (helper === undefined || helper === '') {
		throw new Error(`${CREDENTIAL_HELPER_VARIABLE} is required: the refresh token is stored through it and never printed`)
	}
	const deps = defaultControlOAuthDependencies(helper, env, fetch)
	if (preset === null) return authorizeAdminDevice(origin, deps, lifetime)
	await authorizeDevice({ origin, preset, ...(app === undefined ? {} : { app }), ...(lifetime === undefined ? {} : { lifetime }) }, deps)
}

const decodeIssueKeyResult = (value: unknown): IssueKeyResult => {
	const result = issueKeyResultSchema.safeParse(value)
	if (!result.success) {
		throw new Error('IAM returned an unreadable issueKey result')
	}
	return result.data
}

const registrationLine = (result: RegisterAppResponse): string => `${result.app.id}\t${result.env.env}\t${result.env.provider}`

/**
 * `--worker-dir`: the application root inside the checkout, which only a Cloudflare deploy reads, normalized as it reads it (the console's
 * `workerDirPath` and the provider's `checkoutRelativeDirectory`); absent for the checkout's root, the registry default.
 * Refused when absolute, climbing out with `..`, or holding whitespace or a control character.
 */
const workerDir = (flags: Flags): string | undefined => {
	const raw = optional(flags, 'worker-dir')
	if (raw === undefined) return undefined
	const unsafe = /\s/.test(raw) || [...raw].some((char) => {
		const code = char.codePointAt(0) ?? 0
		return code < 0x20 || code === 0x7f
	})
	const segments = raw.split('/')
	if (raw.startsWith('/') || unsafe || segments.includes('..')) {
		throw new Error('--worker-dir is a path inside the repository: relative, without "..", spaces or control characters')
	}
	const path = segments.filter((segment) => segment !== '' && segment !== '.').join('/')
	return path === '' ? undefined : path
}

/** Everything a registration carries except the manifest, read from flags before any manifest exists. */
type RegistrationInputs = Omit<RegisterAppRequest, 'target' | 'artifact'>

const registrationInputs = (flags: Flags): RegistrationInputs => {
	const installationId = optional(flags, 'installation-id')
	// Three states, because the registry has three: absent resolves from the connected GitHub App,
	// `none` is the anonymous public-repository path, and a number names one installation outright.
	const anonymousSource = installationId === 'none'
	const domain = optional(flags, 'domain')
	const publicOrigin = optional(flags, 'public-origin')
	const origins = crossOrigins(flags)
	const triggerRef = optional(flags, 'trigger-ref')
	const namespaceId = optional(flags, 'namespace')
	const dir = workerDir(flags)
	return {
		id: required(flags, 'app'),
		repoUrl: required(flags, 'repo'),
		env: required(flags, 'env'),
		...(installationId === undefined
			// Blank → resolve from the installed GitHub App, which is what the console's empty field means.
			? { resolveInstallationId: true }
			: anonymousSource
			? { githubInstallationId: null }
			: { githubInstallationId: positiveInteger(installationId, 'installation-id') }),
		...(domain === undefined ? {} : { domain }),
		...(publicOrigin === undefined ? {} : { publicOrigin }),
		...(origins === undefined ? {} : { crossOrigins: origins }),
		...(triggerRef === undefined ? {} : { triggerRef }),
		...(namespaceId === undefined ? {} : { namespaceId }),
		...(dir === undefined ? {} : { workerDir: dir }),
	}
}

/** The one request both `control register` and `app register` send, so the two cannot differ on the wire. */
const registrationRequest = (inputs: RegistrationInputs, provider: string, manifest: JsonValue, label: string): RegisterAppRequest => {
	// The envelope's version is the manifest's own, never a literal: `fabrika app build` writes the
	// version its provider's codec accepts, and a hardcoded one goes stale the moment that codec moves.
	const version = manifestVersion(manifest, label)
	const { id, repoUrl, env, ...placement } = inputs
	return {
		id,
		repoUrl,
		env,
		// An empty placeholder: registration DISCOVERS the real target from the manifest and replaces this.
		target: { provider, version, payload: {} },
		artifact: { provider, version, payload: manifest },
		...placement,
	}
}

/**
 * The registration with the public origin sign-in returns to, when `--public-origin` is not given and the namespace
 * lists `--domain` among the hosts it serves. IAM refuses to return to an environment without one. A namespace lists
 * only the hosts its provider publishes, and Zerops publishes each one over HTTPS.
 */
const withNamespacePublicOrigin = async (body: RegisterAppRequest, client: ControlClient): Promise<RegisterAppRequest> => {
	const { domain, namespaceId } = body
	if (body.publicOrigin !== undefined || domain === undefined || domain === null || namespaceId === undefined || namespaceId === null) {
		return body
	}
	const namespace = await client.namespaces.get({ namespaceId })
	if (!(namespace.hosts ?? []).some((entry) => entry.host === domain)) {
		console.warn(
			`no public origin: namespace ${namespaceId} does not list ${domain}, so sign-in cannot return to ${body.id}/${body.env} `
				+ 'until `apps environments put` sets --public-origin',
		)
		return body
	}
	const publicOrigin = `https://${domain}`
	console.warn(`public origin ${publicOrigin}: namespace ${namespaceId} serves ${domain}`)
	return { ...body, publicOrigin }
}

/** What a registration asks for beside the application: with any of it, the whole is one request a person decides. */
interface SetupSteps {
	readonly variables: readonly { readonly name: string; readonly value: string }[]
	readonly secrets: readonly { readonly name: string; readonly value: string }[]
	readonly deploy: string | undefined
	readonly grants: readonly FirstGrant[]
}

/** A role a person gains with the first version, as the request names both. */
interface FirstGrant {
	readonly email: string
	readonly role: string
	readonly scope?: { readonly type: string; readonly value: string }
}

const secretValuesSchema = z.record(z.string().min(1))

/** The secrets piped in as one JSON object. A refusal never quotes the input: it is the values. */
const readSecretValues = async (input: SecretValueInput): Promise<SetupSteps['secrets']> => {
	const shape = '`--secrets-stdin` reads one JSON object from stdin, a non-empty string value by each secret name: {"NAME": "value"}'
	if (input.isTerminal()) throw new Error(`${shape}. stdin is a terminal; pipe it in`)
	let parsed: unknown
	try {
		parsed = JSON.parse(await input.text())
	} catch {
		throw new Error(`${shape}. What came in is not JSON; nothing was sent`)
	}
	const values = secretValuesSchema.safeParse(parsed)
	if (!values.success || Object.keys(values.data).length === 0) throw new Error(`${shape}. What came in is not that; nothing was sent`)
	return Object.entries(values.data).map(([name, value]) => ({ name, value }))
}

const firstGrant = (raw: string): FirstGrant => {
	const match = /^([^\s:@]+@[^\s:@]+):([^\s:=]+)(?::([^\s:=]+)=(\S+))?$/.exec(raw)
	const [, email, role, type, value] = match ?? []
	if (email === undefined || role === undefined) {
		throw new Error('--grant takes an address and a role, and for a membership role its place: --grant=<email>:<role>[:<dimension>=<value>]')
	}
	return { email, role, ...(type === undefined || value === undefined ? {} : { scope: { type, value } }) }
}

const setupSteps = async (flags: Flags, input: SecretValueInput): Promise<SetupSteps | null> => {
	const variables = (flags.repeated.get('variable') ?? []).map((raw) => {
		const separator = raw.indexOf('=')
		if (separator <= 0 || separator === raw.length - 1) throw new Error('--variable takes a name and a value: --variable=<name>=<value>')
		return { name: raw.slice(0, separator), value: raw.slice(separator + 1) }
	})
	// Read raw, not through `optional`: an empty `--deploy=` (an unset shell variable) is refused, not dropped.
	const deploy = flags.values.get('deploy')
	if (deploy !== undefined && !/^[0-9a-f]{40}$/.test(deploy)) throw new Error('--deploy names one commit by its full SHA, 40 hex characters')
	const grants = (flags.repeated.get('grant') ?? []).map(firstGrant)
	if (grants.length > 0 && deploy === undefined) throw new Error("--grant goes with --deploy: the roles are the ones that commit's contract declares")
	const secrets = flags.secretsStdin ? await readSecretValues(input) : []
	return variables.length === 0 && secrets.length === 0 && deploy === undefined ? null : { variables, secrets, deploy, grants }
}

/** The first 8 hex characters of a value's SHA-256, as the page shows them: the CLI's own, not an echo of Control's. */
const fingerprintOf = (value: string): string => sha256Hex(value).slice(0, 8)

/** Register the application, or with `steps` ask a person for all of it at once; null when the answer is a request. */
const sendRegistration = async (
	client: ControlClient,
	flags: Flags,
	application: RegisterAppRequest,
	steps: SetupSteps | null,
): Promise<RegisterAppResponse | null> => {
	if (steps === null) return directWrite(client, flags, () => client.register(application))
	const { variables, secrets, deploy, grants } = steps
	let created: CreateApprovalRequestResponse
	try {
		created = await client.approvals.requests.create({
			kind: 'setup',
			input: {
				application: jsonValueSchema.parse(JSON.parse(JSON.stringify(application))),
				...(variables.length === 0 ? {} : { variables: variables.map((variable) => ({ ...variable })) }),
				...(secrets.length === 0 ? {} : { secrets: secrets.map((value) => ({ ...value })) }),
				...(deploy === undefined ? {} : { deploy: { commit: deploy } }),
				...(grants.length === 0
					? {}
					: { grants: grants.map(({ email, role, scope }) => ({ email, role, ...(scope === undefined ? {} : { scope: { ...scope } }) })) }),
			},
		})
	} catch (error) {
		// The longest first: a value that holds another would otherwise leave its rest in the message.
		const longestFirst = [...secrets].sort((a, b) => b.value.length - a.value.length)
		throw new Error(longestFirst.reduce((message, { name, value }) => message.replaceAll(value, `[value of ${name}]`), messageOf(error)))
	}
	for (const { name, value } of secrets) {
		console.warn(`${name}: fingerprint ${fingerprintOf(value)}, which the person sees beside the value's length on the page`)
	}
	await handRequest(client, flags, created, { routed: true })
	return null
}

const runRegister = async (
	flags: Flags,
	provider: string | undefined,
	env: Readonly<Record<string, string | undefined>>,
	input: SecretValueInput,
): Promise<void> => {
	if (provider === undefined || provider === '') {
		throw new Error('--provider=<name> is required: it labels the envelope this registration carries.')
	}
	const manifestPath = required(flags, 'manifest')
	const manifest = await readJsonFile(manifestPath)
	const client = controlClient(flags, env)
	const request = registrationRequest(registrationInputs(flags), provider, manifest, manifestPath)
	const steps = await setupSteps(flags, input)
	const result = await sendRegistration(client, flags, await withNamespacePublicOrigin(request, client), steps)
	if (result === null) return
	emit(flags, result, () => registrationLine(result))
}

/** The exact text `app build` would write, and the provider whose envelope carries it. */
export interface CompiledManifest {
	readonly provider: string
	readonly text: string
}

/** Resolves the app's provider and compiles its manifest for one environment; both run the app's own code. */
export type ManifestTextCompiler = (environment: string) => Promise<CompiledManifest>

const IN_MEMORY_MANIFEST = 'the compiled manifest'

/** A failure's message, an RPC refusal's with its type. */
const messageOf = (error: unknown): string =>
	error instanceof RpcError ? `${error.type}: ${error.message}` : error instanceof Error ? error.message : String(error)

/** The message of a failure that ran with `value` in reach, with `value` cut out and named by `label`; none when empty. */
const failureMessage = (error: unknown, value: string, label: string): string => {
	const message = messageOf(error)
	return value === '' ? message : message.replaceAll(value, `[${label}]`)
}

/**
 * `fabrika app register`: compile in memory, then send the SAME request `control register` sends for
 * that manifest read from disk. Inputs, the control origin and the credential are checked before the
 * compile; nothing is written locally in either phase.
 */
export const registerCompiledManifest = async (
	argv: readonly string[],
	compile: ManifestTextCompiler,
	env: Readonly<Record<string, string | undefined>> = process.env,
	input: SecretValueInput = processStdin,
): Promise<void> => {
	const flags = parseControlFlags(argv)
	// Only a Cloudflare deploy reads `workerDir`, and Cloudflare app tooling has no `app register`.
	if (flags.values.has('worker-dir')) {
		throw new Error('`app register` takes no --worker-dir: only a Cloudflare deploy reads it; use `control register`.')
	}
	for (const refused of ['manifest', 'output']) {
		if (flags.values.has(refused)) {
			throw new Error(
				`\`app register\` compiles the manifest in memory and takes no --${refused}; use \`control register --manifest=<path>\` for a built file.`,
			)
		}
	}
	const inputs = registrationInputs(flags)
	// The client checks the credential: the key, or a grant the credential helper holds. The key, when set, is what a
	// failure could quote (`withoutControlKey` cuts it out); a grant's tokens never reach a compile or a refusal.
	const client = controlClient(flags, env)
	const steps = await setupSteps(flags, input)
	let body: RegisterAppRequest
	try {
		const compiled = await compile(inputs.env)
		const manifest = parseJsonText(compiled.text, IN_MEMORY_MANIFEST)
		body = registrationRequest(inputs, compiled.provider, manifest, IN_MEMORY_MANIFEST)
	} catch (error) {
		throw new Error(`Compile phase failed; nothing was registered. ${withoutControlKey(messageOf(error), env)}`)
	}
	let result: RegisterAppResponse | null
	try {
		const registered = await withNamespacePublicOrigin(body, client)
		result = await sendRegistration(client, flags, registered, steps)
	} catch (error) {
		if (error instanceof ApprovalPendingError) throw error
		throw new Error(
			`Register phase failed after a successful compile; no manifest file was written. ${withoutControlKey(messageOf(error), env)}`,
		)
	}
	if (result === null) return
	emit(flags, result, () => registrationLine(result))
}

/**
 * `apps environments put` is how a REGISTERED app takes a changed manifest — `register` creates and
 * refuses a second app with the same id, so it cannot serve a redeploy of a moved descriptor.
 *
 * It replaces the whole environment record, so every optional placement flag left out is cleared. That
 * is the procedure's own semantics, shared with the console, not a choice made here.
 */
const runEnvironments = async (
	verb: string | undefined,
	flags: Flags,
	provider: string | undefined,
	env: Readonly<Record<string, string | undefined>>,
): Promise<void> => {
	const client = controlClient(flags, env)
	if (verb === 'list') {
		const appId = required(flags, 'app')
		const result = await client.apps.environments.list({ appId })
		emitList(flags, result, environmentLine, `app ${appId} has no environments`)
		return
	}
	if (verb === 'put') {
		if (provider === undefined || provider === '') {
			throw new Error('--provider=<name> is required: it labels the envelope this environment carries.')
		}
		const manifestPath = required(flags, 'manifest')
		const manifest = await readJsonFile(manifestPath)
		const version = manifestVersion(manifest, manifestPath)
		const domain = optional(flags, 'domain')
		const publicOrigin = optional(flags, 'public-origin')
		const origins = crossOrigins(flags)
		const triggerRef = optional(flags, 'trigger-ref')
		const namespaceId = optional(flags, 'namespace')
		const kind = environmentKind(flags)
		const environment: PutAppEnvRequest = {
			// The same empty placeholder `register` sends: the target is DISCOVERED from the manifest.
			target: { provider, version, payload: {} },
			artifact: { provider, version, payload: manifest },
			...(domain === undefined ? {} : { domain }),
			...(publicOrigin === undefined ? {} : { publicOrigin }),
			...(origins === undefined ? {} : { crossOrigins: origins }),
			...(triggerRef === undefined ? {} : { triggerRef }),
			...(namespaceId === undefined ? {} : { namespaceId }),
			...(kind === undefined ? {} : { kind }),
		}
		const target = { appId: required(flags, 'app'), env: required(flags, 'env') }
		const result = await directWrite(client, flags, () => client.apps.environments.put({ ...target, environment }))
		if (result === null) return
		emit(flags, result, () => `${result.appId}\t${result.env}\t${result.provider}`)
		return
	}
	if (verb === 'suspend' || verb === 'resume') {
		const target = { appId: required(flags, 'app'), env: required(flags, 'env') }
		const result = await directWrite(
			client,
			flags,
			() => verb === 'suspend' ? client.apps.environments.suspend(target) : client.apps.environments.resume(target),
		)
		if (result === null) return
		if (result.namespaceId !== null) {
			console.warn(
				`the proxy of namespace ${result.namespaceId} is rebuilding; follow it: fabrika control namespaces get --namespace=${result.namespaceId}`,
			)
		}
		emit(flags, result, () => `${result.appId}\t${result.env}\t${result.suspendedAt === undefined ? 'serving' : 'suspended'}`)
		return
	}
	if (verb === 'delete') {
		const target = { appId: required(flags, 'app'), env: required(flags, 'env') }
		if (flags.request) return requestChange(client, flags, 'apps.environments.delete', target)
		// Never turned into a request by itself: a protected environment's refusal comes back as it is.
		const result = await client.apps.environments.delete(target)
		// The delete committed; an audit entry Control could not record is the operator's to follow up, not a failure.
		if (result.warning !== undefined) console.warn(`warning\t${result.warning}`)
		emit(flags, result, () => deletedEnvironmentLines(target, result))
		return
	}
	throw new Error(`Unknown \`control apps environments\` verb: ${verb ?? '(missing)'}`)
}

/**
 * One `released` line per resource name the delete freed, one `removed` line per thing the provider deleted of the
 * environment and one `kept` line per thing it left for the operator (each with how to remove it), then `deleted`. An
 * older Control answers none of them.
 */
const deletedEnvironmentLines = (target: { readonly appId: string; readonly env: string }, result: DeleteAppEnvResponse): string =>
	[
		...(result.released ?? []).flatMap((entry) => entry.resourceKeys.map((key) => `released\t${entry.namespaceId}\t${key}`)),
		...(result.removed ?? []).map((line) => `removed\t${line}`),
		...(result.kept ?? []).map((line) => `kept\t${line}`),
		`deleted\t${target.appId}\t${target.env}`,
	].join('\n')

/** `--kind`, set only when the environment is created: a `dev` environment follows one workspace (ADR-0049). */
const environmentKind = (flags: Flags): AppEnvKind | undefined => {
	const kind = optional(flags, 'kind')
	if (kind === undefined) return undefined
	const known = APP_ENV_KINDS.find((candidate) => candidate === kind)
	if (known === undefined) throw new Error(`--kind must be one of ${APP_ENV_KINDS.join(', ')}`)
	return known
}

/** One environment per line; the cross origins are comma-joined, `-` when it lists none (a Control older than the field included). */
export const environmentLine = (item: Pick<AppEnvDto, 'appId' | 'env' | 'provider' | 'domain'> & Partial<Pick<AppEnvDto, 'crossOrigins'>>): string =>
	`${item.appId}\t${item.env}\t${item.provider}\t${item.domain ?? '-'}\t${
		item.crossOrigins === undefined || item.crossOrigins.length === 0 ? '-' : item.crossOrigins.join(',')
	}`

/**
 * A variable is NOT a secret: its value is stored and read back in clear, so it takes a flag. The one
 * thing an app cannot commit and fabrika cannot infer — an installation's IAM issuer, say — is written
 * here, and the deploy carries it to the service's environment.
 */
const runVariables = async (verb: string | undefined, flags: Flags, env: Readonly<Record<string, string | undefined>>): Promise<void> => {
	const client = controlClient(flags, env)
	const appId = required(flags, 'app')
	const scope = optional(flags, 'env')
	if (verb === 'list') {
		const result = await client.apps.variables.list({ appId })
		emitList(flags, result, (item) => `${item.env ?? '*'}\t${item.name}\t${item.value}`, `app ${appId} has no variables`)
		return
	}
	if (verb === 'put') {
		const variable: PutAppVarRequest = {
			name: required(flags, 'name'),
			value: required(flags, 'value'),
			...(scope === undefined ? {} : { env: scope }),
			...(flags.notSecret ? { notSecret: true } : {}),
		}
		if (flags.request) {
			await requestChange(client, flags, 'apps.variables.put', { appId, variable: { ...variable } })
			return
		}
		const result = await directWrite(client, flags, () => client.apps.variables.put({ appId, variable }))
		if (result === null) return
		emit(flags, result, () => `${result.env ?? '*'}\t${result.name}\t${result.value}`)
		return
	}
	if (verb === 'delete') {
		const target = { appId, name: required(flags, 'name'), ...(scope === undefined ? {} : { env: scope }) }
		if (flags.request) {
			await requestChange(client, flags, 'apps.variables.delete', target)
			return
		}
		const result = await directWrite(client, flags, () => client.apps.variables.delete(target))
		if (result === null) return
		emit(flags, result, () => (result.ok ? 'deleted' : 'not deleted'))
		return
	}
	throw new Error(`Unknown \`control apps variables\` verb: ${verb ?? '(missing)'}`)
}

/** Where `apps secrets put` reads a secret's value. The CLI reads the process's stdin; a test hands its own. */
export interface SecretValueInput {
	readonly isTerminal: () => boolean
	readonly text: () => Promise<string>
}

const processStdin: SecretValueInput = {
	isTerminal: () => process.stdin.isTTY === true,
	text: () => Bun.stdin.text(),
}

/** What a command says when nothing usable comes in on stdin. */
interface PipedValue {
	readonly terminal: string
	readonly empty: string
}

const secretInput = (appId: string, name: string): PipedValue => ({
	terminal: '`apps secrets put` reads the value from stdin, and stdin is a terminal. Pipe the value in, for example: '
		+ `openssl rand -base64 32 | fabrika control apps secrets put --app=${appId} --name=${name}`,
	empty: '`apps secrets put` read an empty value from stdin; nothing was stored',
})

const WEBHOOK_ADDRESS: PipedValue = {
	terminal: '`--address-stdin` reads the address from stdin, and stdin is a terminal. Pipe the address in',
	empty: '`--address-stdin` read an empty address from stdin; nothing was asked',
}

/** The value piped in, without the one newline `echo` or a heredoc ends it with. */
const readPipedValue = async (input: SecretValueInput, says: PipedValue): Promise<string> => {
	if (input.isTerminal()) throw new Error(says.terminal)
	const value = (await input.text()).replace(/\r?\n$/, '')
	if (value === '') throw new Error(says.empty)
	return value
}

/**
 * A secret's value is write-only: it comes in on stdin, never as a flag a shell history or a process listing
 * keeps, and no verb prints it. Control seals it and keeps only a reference.
 */
const runSecrets = async (
	verb: string | undefined,
	flags: Flags,
	env: Readonly<Record<string, string | undefined>>,
	input: SecretValueInput,
): Promise<void> => {
	const client = controlClient(flags, env)
	const appId = required(flags, 'app')
	const scope = optional(flags, 'env')
	if (verb === 'list') {
		const result = await client.apps.secrets.list({ appId })
		emitList(flags, result, (item) => `${item.env ?? '*'}\t${item.name}\t${item.storage}`, `app ${appId} has no secrets`)
		return
	}
	if (verb === 'put') {
		if (flags.values.has('value')) {
			throw new Error('`apps secrets put` takes no --value: pipe the value in on stdin, so it stays out of shell history and process listings')
		}
		const name = required(flags, 'name')
		const value = await readPipedValue(input, secretInput(appId, name))
		const secret: PutAppSecretRequest = { name, value, ...(scope === undefined ? {} : { env: scope }) }
		if (flags.request) {
			await requestChange(client, flags, 'apps.secrets.put', { appId, secret: { ...secret } }, value)
			return
		}
		let result: AppSecretDto | null
		try {
			result = await directWrite(client, flags, () => client.apps.secrets.put({ appId, secret }), value)
		} catch (error) {
			if (error instanceof ApprovalPendingError) throw error
			throw new Error(failureMessage(error, value, 'secret value'))
		}
		if (result === null) return
		emit(flags, result, () => `${result.env ?? '*'}\t${result.name}\tok`)
		return
	}
	if (verb === 'delete') {
		const target = { appId, name: required(flags, 'name'), ...(scope === undefined ? {} : { env: scope }) }
		if (flags.request) {
			await requestChange(client, flags, 'apps.secrets.delete', target)
			return
		}
		const result = await directWrite(client, flags, () => client.apps.secrets.delete(target))
		if (result === null) return
		emit(flags, result, () => (result.ok ? 'deleted' : 'not deleted'))
		return
	}
	throw new Error(`Unknown \`control apps secrets\` verb: ${verb ?? '(missing)'}`)
}

const runApps = async (
	verb: string | undefined,
	flags: Flags,
	provider: string | undefined,
	env: Readonly<Record<string, string | undefined>>,
	input: SecretValueInput,
): Promise<void> => {
	if (verb === 'secrets') {
		await runSecrets(flags.positional[1], flags, env, input)
		return
	}
	if (verb === 'variables') {
		await runVariables(flags.positional[1], flags, env)
		return
	}
	if (verb === 'environments') {
		await runEnvironments(flags.positional[1], flags, provider, env)
		return
	}
	const client = controlClient(flags, env)
	if (verb === 'list') {
		const result = await client.apps.list()
		emitList(flags, result, appLine, 'no applications registered yet')
		return
	}
	if (verb === 'get') {
		const result = await client.apps.get({ appId: required(flags, 'app') })
		emit(flags, result, () => appLine(result))
		return
	}
	if (verb === 'delete') {
		const target = { appId: required(flags, 'app') }
		if (!flags.request) throw new Error('`control apps delete` only asks a person to delete the application: add --request')
		return requestChange(client, flags, 'apps.delete', target)
	}
	throw new Error(`Unknown \`control apps\` verb: ${verb ?? '(missing)'}`)
}

const runRuns = async (verb: string | undefined, flags: Flags, env: Readonly<Record<string, string | undefined>>): Promise<void> => {
	const client = controlClient(flags, env)
	if (verb === 'list') {
		const appId = optional(flags, 'app')
		const environment = optional(flags, 'env')
		const limit = optional(flags, 'limit')
		const result = await client.runs.list({
			...(appId === undefined ? {} : { appId }),
			...(environment === undefined ? {} : { env: environment }),
			...(limit === undefined ? {} : { limit: positiveInteger(limit, 'limit') }),
		})
		emitList(flags, result, runLine, 'no runs')
		return
	}
	if (verb === 'get') {
		const result = await client.runs.get({ runId: required(flags, 'run') })
		const hint = runHint(result)
		if (hint !== null) console.warn(hint)
		emit(flags, result, () => runLine(result))
		return
	}
	if (verb === 'log') {
		const result = await client.runs.log({ runId: required(flags, 'run') })
		emit(flags, result, () => result.lines.map((line) => line.text).join('\n'))
		return
	}
	throw new Error(`Unknown \`control runs\` verb: ${verb ?? '(missing)'}`)
}

/** Also `fabrika namespace`'s row, which reads only these fields of Control's answer. */
export const namespaceLine = (namespace: Pick<DeploymentNamespaceDto, 'id' | 'env' | 'state' | 'exclusiveAppId'>): string =>
	`${namespace.id}\t${namespace.env}\t${namespace.state}\t${namespace.exclusiveAppId ?? '-'}`

/** One line per host the placement serves: a `free` one is exactly what the next `--domain` accepts. */
const namespaceHostLines = (namespace: DeploymentNamespaceDetailDto): string[] =>
	(namespace.hosts ?? []).map((entry) =>
		`${entry.host}\t${entry.port}\t${entry.takenBy === undefined ? 'free' : `taken by ${entry.takenBy.appId}/${entry.takenBy.environment}`}`
	)

/**
 * One `<path>\t<value>` row per scalar of a provider payload, keyed by its path in `--json`. The payload
 * is the provider's own schema, so it is walked rather than decoded. A multi-line string — a whole
 * descriptor file — cannot be a row cell, so its row names only its size.
 */
const payloadRows = (path: string, value: JsonValue): string[] => {
	if (Array.isArray(value)) {
		return value.length === 0 ? [`${path}\t[]`] : value.flatMap((item, index) => payloadRows(`${path}.${index}`, item))
	}
	if (typeof value === 'object' && value !== null) {
		const entries = Object.entries(value)
		return entries.length === 0 ? [`${path}\t{}`] : entries.flatMap(([key, item]) => payloadRows(`${path}.${key}`, item))
	}
	return [`${path}\t${value === null ? 'null' : cell(String(value))}`]
}

/** A value that would break a row — a line break or a tab — is shown by size only; `--json` prints it whole. */
const cell = (value: string): string => /[\r\n\t]/.test(value) ? `(${new TextEncoder().encode(value).byteLength} bytes; --json prints it)` : value

export const namespacePlanLines = (plan: PlanDeploymentNamespaceResponse): string[] => [
	`namespace.id\t${plan.namespace.id}`,
	`namespace.env\t${plan.namespace.env}`,
	`namespace.exclusiveAppId\t${plan.namespace.exclusiveAppId ?? '-'}`,
	`namespace.target.provider\t${plan.namespace.target.provider}`,
	`namespace.target.version\t${plan.namespace.target.version}`,
	...payloadRows('namespace.target.payload', plan.namespace.target.payload),
	`presentation.preset\t${plan.presentation.preset}`,
	`presentation.title\t${cell(plan.presentation.title)}`,
	...plan.presentation.facts.map((fact) => `presentation.fact\t${cell(fact.label)}\t${cell(fact.value)}`),
	...plan.presentation.instructions.map((instruction) => `presentation.instruction\t${cell(instruction)}`),
]

/**
 * The failure is a DIAGNOSTIC, so it goes to stderr and leaves the data columns above untouched. A `failed` state is an
 * answer, not a command failure, so the exit code stays 0, and the line names the verb that resumes it. An unconfirmed
 * update is the exception: only retrying that update clears it, and its message says so.
 */
const warnNamespaceFailure = (namespace: DeploymentNamespaceDto): void => {
	// Falsy, not `=== null`: a control plane that omits the field must not print an empty diagnostic.
	if (namespace.lastError) console.warn(`${namespace.lastErrorCode ?? 'unknown'}: ${namespace.lastError}`)
	if (namespace.state === 'failed' && namespace.unconfirmedTarget === undefined) {
		console.warn(`resume it with: fabrika control namespaces reconcile --namespace=${namespace.id}`)
	}
}

/** Placement flags are the preset's overrides, so only the ones actually given are sent. */
const namespacePlan = (flags: Flags): PlanDeploymentNamespaceRequest => {
	const exclusiveAppId = optional(flags, 'exclusive-app')
	const options = placementOptions(flags)
	return {
		id: required(flags, 'namespace'),
		env: required(flags, 'env'),
		preset: required(flags, 'preset'),
		...(exclusiveAppId === undefined ? {} : { exclusiveAppId }),
		...(Object.keys(options).length === 0 ? {} : { options }),
	}
}

const placementOptions = (flags: Flags): Record<string, JsonValue> => {
	const options: Record<string, JsonValue> = {}
	const project = optional(flags, 'project')
	const corePackage = optional(flags, 'core-package')
	const publicAccess = optional(flags, 'public-access')
	if (project !== undefined) options['projectName'] = project
	if (corePackage !== undefined) options['corePackage'] = corePackage
	if (publicAccess !== undefined) options['publicAccess'] = publicAccess
	const postgres = postgresOption(flags)
	if (postgres !== undefined) options['postgres'] = postgres
	return options
}

const postgresOption = (flags: Flags): JsonValue | undefined => {
	const postgresType = optional(flags, 'postgres-type')
	const postgresProfile = optional(flags, 'postgres-profile')
	// Together or not at all: a type without a profile gets the platform's default, which for HA is the dedicated ~$72 one.
	if ((postgresType === undefined) !== (postgresProfile === undefined)) throw new Error('--postgres-type and --postgres-profile go together')
	return postgresType === undefined || postgresProfile === undefined ? undefined : { type: postgresType, profile: postgresProfile }
}

const runNamespaces = async (verb: string | undefined, flags: Flags, env: Readonly<Record<string, string | undefined>>): Promise<void> => {
	const client = controlClient(flags, env)
	if (verb === 'list') {
		const result = await client.namespaces.list()
		emitList(flags, result, namespaceLine, 'no deployment namespaces yet')
		return
	}
	if (verb === 'get') {
		const result = await client.namespaces.get({ namespaceId: required(flags, 'namespace') })
		warnNamespaceFailure(result)
		emit(flags, result, () => [namespaceLine(result), ...namespaceHostLines(result)].join('\n'))
		return
	}
	if (verb === 'plan') {
		const result = await client.namespaces.plan(namespacePlan(flags))
		emit(flags, result, () => namespacePlanLines(result).join('\n'))
		return
	}
	if (verb === 'reconcile') {
		// Provisioning checkpoints its progress, so a namespace left `failed` by a denied or interrupted
		// call is resumed by re-queueing it here rather than by creating a second one under another id.
		const result = await client.namespaces.reconcile({ namespaceId: required(flags, 'namespace') })
		emit(flags, result, () => namespaceLine(result))
		return
	}
	if (verb === 'remove') {
		const result = await client.namespaces.remove({ namespaceId: required(flags, 'namespace') })
		// Fabrika holds OWNER on the projects it creates and deletes none of them here (ADR-0034), so what
		// it has just stopped tracking is named for the operator to remove by hand. Only the facts the
		// provider MARKED as live resources: a policy fact is not something anyone has to go and delete.
		for (const fact of (result.removed.presentation?.facts ?? []).filter((fact) => fact.resource === true)) {
			console.warn(`retained\t${fact.label}\t${fact.value}`)
		}
		emit(flags, result, () => namespaceLine(result.removed))
		return
	}
	if (verb === 'release-claims') {
		const result = await client.namespaces.releaseClaims({
			namespaceId: required(flags, 'namespace'),
			appId: required(flags, 'app'),
			env: required(flags, 'env'),
		})
		if (result.warning !== undefined) console.warn(`warning\t${result.warning}`)
		emit(flags, result, () => result.released.map((key) => `released\t${key}`).join('\n'))
		return
	}
	if (verb === 'update') {
		const namespaceId = required(flags, 'namespace')
		if (required(flags, 'proxy-source') !== 'current') {
			throw new Error('--proxy-source takes only `current`: the source this control plane deploys new placements from')
		}
		// The envelope names the provider and codec the stored target already has; the provider merges the field over it.
		const { target } = await client.namespaces.get({ namespaceId })
		const result = await client.namespaces.update({
			namespaceId,
			namespace: { target: { provider: target.provider, version: target.version, payload: { proxySource: 'current' } } },
		})
		warnNamespaceFailure(result)
		emit(flags, result, () => namespaceLine(result))
		return
	}
	if (verb === 'create') {
		const request = namespacePlan(flags)
		// Plan then commit THAT plan, exactly as the console's two-step form does — never a second
		// derivation, which could differ if the provider's defaults moved between the two calls.
		const planned = await client.namespaces.plan(request)
		const result = await client.namespaces.create({
			id: request.id,
			env: request.env,
			target: planned.namespace.target,
			...(request.exclusiveAppId === undefined ? {} : { exclusiveAppId: request.exclusiveAppId }),
		})
		warnNamespaceFailure(result)
		emit(flags, result, () => namespaceLine(result))
		return
	}
	throw new Error(`Unknown \`control namespaces\` verb: ${verb ?? '(missing)'}`)
}

// ── IAM's client registry (ADR-0089) ─────────────────────────────────────────
// `external-apps` and `oauth-clients` call IAM's `/admin/rpc` with the provisioning key as the bearer, the credential
// Control's own IAM provisioning client sends, or without it with a person's `admin` device grant (ADR-0049 rule 2).

const PROVISIONING_KEY_LABEL = '[FABRIKA_IAM_PROVISIONING_KEY]'
const ADMIN_GRANT_TOKEN_LABEL = "[the admin grant's access token]"

/** `text` with the provisioning key cut out: every diagnostic of the registry verbs passes through it. */
const withoutProvisioningKey = (text: string, env: Readonly<Record<string, string | undefined>>): string => {
	const key = env['FABRIKA_IAM_PROVISIONING_KEY']?.trim()
	return key === undefined || key === '' ? text : text.replaceAll(key, PROVISIONING_KEY_LABEL)
}

export type IamAdminClient = InferRpcClient<IamAdminRpcContract>

/** Neither IAM credential is set; both are read from the environment only. */
const MISSING_IAM_CREDENTIAL = `FABRIKA_IAM_PROVISIONING_KEY is required (environment only — it has no flag), or ${CREDENTIAL_HELPER_VARIABLE} `
	+ 'after `fabrika control auth device --preset=admin`.'

/**
 * The bearer of IAM's admin RPC: FABRIKA_IAM_PROVISIONING_KEY when it is set, else an access token of the person's `admin`
 * device grant, refreshed through the credential helper.
 */
const iamAdminBearer = (
	origin: string,
	env: Readonly<Record<string, string | undefined>>,
	send: RpcFetch,
	oauth: ControlOAuthDependencies | undefined,
): () => Promise<string> => {
	const key = env['FABRIKA_IAM_PROVISIONING_KEY']?.trim()
	if (key !== undefined && key !== '') return () => Promise.resolve(key)
	const helper = env[CREDENTIAL_HELPER_VARIABLE]?.trim()
	if (helper === undefined || helper === '') throw new Error(MISSING_IAM_CREDENTIAL)
	return iamAdminOAuthBearer(origin, oauth ?? defaultControlOAuthDependencies(helper, env, send))
}

/** IAM's admin RPC at its public origin, with a credential from the environment only and no redirect followed. */
export const iamAdminClient = (
	url: string | undefined,
	env: Readonly<Record<string, string | undefined>>,
	send: RpcFetch = fetch,
	oauth?: ControlOAuthDependencies,
): IamAdminClient => {
	const origin = credentialOrigin(url ?? env['FABRIKA_IAM_RPC_URL'], IAM_ORIGIN)
	const bearer = iamAdminBearer(origin, env, send, oauth)
	const provisioned = (env['FABRIKA_IAM_PROVISIONING_KEY']?.trim() ?? '') !== ''
	return createRpcClient<IamAdminRpcContract>({
		baseUrl: `${origin}/admin/rpc`,
		bounceOnAuth: false,
		fetch: async (input, init) => {
			let key: string
			try {
				key = await bearer()
			} catch (error) {
				// The RPC client reads a rejected fetch as "Network request failed"; this answer keeps the reason.
				const message = error instanceof Error ? error.message : 'the IAM credential could not be obtained'
				return Response.json({ error: { type: 'credential', message } }, { status: 401 })
			}
			const headers = new Headers(init?.headers)
			headers.set('authorization', `Bearer ${key}`)
			let response: Response
			try {
				// A followed 307/308 would re-send the provisioning key to wherever it points; the client refuses a 3xx.
				response = await send(input, { ...init, headers, redirect: 'manual' })
			} catch (cause) {
				// The RPC client reads a rejected fetch as "Network request failed"; this answer keeps the reason.
				return Response.json({ error: { type: 'transport', message: unreachableIam(origin, cause) } }, { status: 502 })
			}
			return await withoutEchoedKey(response, key, { service: 'IAM', label: provisioned ? PROVISIONING_KEY_LABEL : ADMIN_GRANT_TOKEN_LABEL })
		},
	})
}

const roleFileSchema = z.object({ key: z.string(), name: z.string() }).strict()
const externalAppClientFileSchema = z.object({
	clientId: z.string(),
	redirectUris: z.array(z.string()),
	metadataUrl: z.string().nullable().optional(),
}).strict()
const externalAppFileSchema = z.object({
	app: z.string(),
	name: z.string(),
	resource: z.string(),
	roles: z.array(roleFileSchema).nullable().optional(),
	clients: z.array(externalAppClientFileSchema),
}).strict()
const oauthClientFileSchema = z.object({
	clientId: z.string(),
	label: z.enum(OAUTH_CLIENT_PROVIDERS),
	redirectUris: z.array(z.string()),
	metadataUrl: z.string().nullable().optional(),
}).strict()

/** What IAM refuses of one client's coordinates, checked with the contract's own predicates. */
const clientProblems = (at: string, client: { clientId: string; redirectUris: string[]; metadataUrl?: string | null | undefined }): string[] => {
	const problems: string[] = []
	if (!isCimdClientId(client.clientId)) problems.push(`${at}.clientId must be the https URL of the client's metadata document, with a path`)
	const uris = client.redirectUris
	if (uris.length === 0 || uris.length > 32 || !uris.every((uri) => isOAuthResourceUri(uri)) || new Set(uris).size !== uris.length) {
		problems.push(`${at}.redirectUris must list 1 to 32 distinct exact https URLs (loopback http locally) without a fragment`)
	}
	if (client.metadataUrl != null && !isHttpsDocumentUrl(client.metadataUrl)) {
		problems.push(`${at}.metadataUrl must be an https URL without credentials or a fragment, or null`)
	}
	return problems
}

/** Zod's complaints about a file's shape, each as `<path>: <message>`; never the value it read. */
const shapeProblems = (error: z.ZodError): string[] =>
	error.issues.map((issue) => `${issue.path.length === 0 ? '(file)' : issue.path.join('.')}: ${issue.message}`)

const refuseFile = (path: string, what: string, problems: readonly string[]): never => {
	throw new Error(`${path} is not ${what}:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`)
}

/** An `externalApps.put` request from a file, checked against the contract before it is sent; IAM checks it again. */
export const parseExternalAppFile = (value: JsonValue, path: string): PutExternalAppRequest => {
	const shape = externalAppFileSchema.safeParse(value)
	if (!shape.success) return refuseFile(path, 'an external application', shapeProblems(shape.error))
	const file = shape.data
	const problems: string[] = []
	if (!isOAuthIdentityAppId(file.app)) problems.push('app must be lowercase letters, digits and dashes, without `@`, at most 63 characters')
	const nameProblem = displayNameProblem(file.name)
	if (nameProblem !== null) problems.push(`name ${nameProblem}`)
	if (!isOAuthResourceUri(file.resource) || !file.resource.startsWith('https://')) problems.push('resource must be an https URI without a fragment')
	const roles = file.roles ?? []
	if (roles.length > MAX_OAUTH_IDENTITY_ROLES) problems.push(`roles holds at most ${MAX_OAUTH_IDENTITY_ROLES} roles`)
	for (const [index, role] of roles.entries()) {
		if (!isOAuthIdentityRoleKey(role.key)) problems.push(`roles.${index}.key must be lowercase like an app id and no built-in role`)
		else if (roles.findIndex((other) => other.key === role.key) !== index) problems.push(`roles.${index}.key repeats '${role.key}'`)
		if (role.name === '' || role.name.length > 100) problems.push(`roles.${index}.name must be 1 to 100 characters`)
	}
	if (file.clients.length > MAX_EXTERNAL_APP_CLIENTS) problems.push(`clients holds at most ${MAX_EXTERNAL_APP_CLIENTS} clients`)
	for (const [index, client] of file.clients.entries()) {
		problems.push(...clientProblems(`clients.${index}`, client))
		if (file.clients.findIndex((other) => other.clientId === client.clientId) !== index) problems.push(`clients.${index}.clientId repeats a client`)
	}
	if (problems.length > 0) return refuseFile(path, 'an external application', problems)
	return {
		app: file.app,
		name: file.name,
		resource: file.resource,
		roles: roles.length === 0 ? null : roles,
		clients: file.clients.map((client) => ({ clientId: client.clientId, redirectUris: client.redirectUris, metadataUrl: client.metadataUrl ?? null })),
	}
}

/** An `oauthClients.put` request (an MCP authoring client) from a file, checked against the contract before it is sent. */
export const parseOAuthClientFile = (value: JsonValue, path: string): PutOAuthClientRequest => {
	const shape = oauthClientFileSchema.safeParse(value)
	if (!shape.success) return refuseFile(path, 'an authoring client', shapeProblems(shape.error))
	const file = shape.data
	const problems = clientProblems('(file)', file)
	if (problems.length > 0) return refuseFile(path, 'an authoring client', problems)
	return { clientId: file.clientId, label: file.label, redirectUris: file.redirectUris, metadataUrl: file.metadataUrl ?? null }
}

/** What `external-apps get` prints: the file `external-apps put` takes back, so a record can be kept and edited as a file. */
export const externalAppFile = (app: ExternalAppDto): PutExternalAppRequest => ({
	app: app.app,
	name: app.name ?? app.app,
	resource: app.resource,
	roles: app.roles,
	clients: app.clients,
})

const externalAppLine = (app: ExternalAppDto): string =>
	[app.app, app.name ?? '', app.resource, `${app.roles?.length ?? 0} roles`, `${app.clients.length} clients`].join('\t')

const oauthClientLine = (client: OAuthClientDto): string =>
	[client.clientId, client.label, client.externalApp ?? 'authoring', client.redirectUris.join(',')].join('\t')

const positionalArgument = (flags: Flags, what: string, usage: string): string => {
	const value = flags.positional[1]
	if (value === undefined || value === '') throw new Error(`${usage} needs ${what}`)
	if (flags.positional.length > 2) throw new Error(`${usage} takes only ${what}`)
	return value
}

const fileArgument = async (flags: Flags): Promise<{ readonly path: string; readonly value: JsonValue }> => {
	const path = required(flags, 'file')
	return { path, value: await readJsonFile(path) }
}

const runExternalApps = async (verb: string | undefined, flags: Flags, env: Readonly<Record<string, string | undefined>>): Promise<void> => {
	if (verb === 'put') {
		const { path, value } = await fileArgument(flags)
		const request = parseExternalAppFile(value, path)
		const result = await iamAdminClient(flags.values.get('iam-url'), env).externalApps.put(request)
		emit(flags, result, () => externalAppLine(result))
		return
	}
	if (verb === 'list') {
		if (flags.positional.length > 1) throw new Error('`control external-apps list` takes no argument')
		const result = await iamAdminClient(flags.values.get('iam-url'), env).externalApps.list()
		emitList(flags, result, externalAppLine, 'no external applications registered')
		return
	}
	if (verb === 'get') {
		const app = positionalArgument(flags, 'an app id', '`control external-apps get`')
		const result = await iamAdminClient(flags.values.get('iam-url'), env).externalApps.get({ app })
		console.info(JSON.stringify(flags.json ? result : externalAppFile(result), null, 2))
		return
	}
	if (verb === 'delete') {
		const app = positionalArgument(flags, 'an app id', '`control external-apps delete`')
		const result = await iamAdminClient(flags.values.get('iam-url'), env).externalApps.delete({ app })
		emit(flags, result, () => 'deleted')
		return
	}
	throw new Error(`Unknown \`control external-apps\` verb: ${verb ?? '(missing)'}`)
}

const runOAuthClients = async (verb: string | undefined, flags: Flags, env: Readonly<Record<string, string | undefined>>): Promise<void> => {
	if (verb === 'put') {
		const { path, value } = await fileArgument(flags)
		const request = parseOAuthClientFile(value, path)
		const result = await iamAdminClient(flags.values.get('iam-url'), env).oauthClients.put(request)
		emit(flags, result, () => oauthClientLine(result))
		return
	}
	if (verb === 'list') {
		if (flags.positional.length > 1) throw new Error('`control oauth-clients list` takes no argument')
		const result = await iamAdminClient(flags.values.get('iam-url'), env).oauthClients.list()
		emitList(flags, result, oauthClientLine, 'no OAuth clients registered')
		return
	}
	if (verb === 'delete') {
		const clientId = positionalArgument(flags, 'a client id', '`control oauth-clients delete`')
		const result = await iamAdminClient(flags.values.get('iam-url'), env).oauthClients.delete({ clientId })
		emit(flags, result, () => 'deleted')
		return
	}
	throw new Error(`Unknown \`control oauth-clients\` verb: ${verb ?? '(missing)'}`)
}

const runDump = async (flags: Flags, env: Readonly<Record<string, string | undefined>>): Promise<void> => {
	const out = required(flags, 'out')
	const store = optional(flags, 'store')
	const app = optional(flags, 'app')
	const environment = optional(flags, 'env')
	const backup = flags.values.get('backup')
	// An empty `--backup=` (an unset shell variable) must not fall back to the newest provider backup.
	if (backup === '') throw new Error('--backup= names no backup; pass the id `fabrika env backups` lists')
	const input = dumpInput({
		fresh: flags.fresh,
		...(store === undefined ? {} : { store }),
		...(app === undefined ? {} : { app }),
		...(environment === undefined ? {} : { env: environment }),
		...(backup === undefined ? {} : { backup }),
	})
	const client = controlClient(flags, env)
	if (backup !== undefined) {
		const { writeDumpSqliteFile } = await import('@fabrika/app/dump')
		const { dump: dto, written } = await downloadBackupAsSqlite(out, () => client.data.dump(input), fetch, writeDumpSqliteFile)
		const rows = written.tables.reduce((total, table) => total + table.rows, 0)
		console.warn(`${written.tables.length} tables, ${rows} rows, each table checked against the backup's manifest`)
		emit(flags, dumpJson(dto, written), () => dumpLine(dto, written))
		return
	}
	const { dump: dto, written } = await downloadDump(out, () => client.data.dump(input), fetch)
	if (dto.shared) console.warn(`${dto.store} is the namespace's shared database: the file holds every application that shares it`)
	emit(flags, dumpJson(dto, written), () => dumpLine(dto, written))
}

const runDeploy = async (flags: Flags, env: Readonly<Record<string, string | undefined>>): Promise<void> => {
	const ref = optional(flags, 'ref')
	const client = controlClient(flags, env)
	const created = await client.deploy({
		appId: required(flags, 'app'),
		env: required(flags, 'env'),
		...(ref === undefined ? {} : { ref }),
	})
	const result = flags.wait ? await followRun((runId) => client.runs.get({ runId }), created, { intervalMs: WAIT_INTERVAL_MS }) : created
	const hint = runHint(result)
	if (hint !== null && !flags.wait) console.warn(hint)
	emit(flags, result, () => runLine(result))
}

/** How often `deploy --wait` reads the run, and `requests get --wait` the request, again. */
const WAIT_INTERVAL_MS = 5000

/**
 * What stderr says about a run beside its row: the link a person approves it at, or why it failed. A non-person's
 * deploy of a protected environment carries the link from its creation (ADR-0050 §4).
 */
export const runHint = (run: RunDto): string | null => {
	if (run.status === 'failed') {
		if (run.failureCause === 'rejected') return 'a person refused this deploy; nothing was deployed'
		if (run.failureCause === 'expired') return 'nobody approved or refused this deploy before its deadline, so it expired; nothing was deployed'
		if (run.supersededBy !== undefined) {
			return `the newer run ${run.supersededBy} of this environment was approved or succeeded first, so this one did not deploy`
		}
		return `why it failed: fabrika control runs log --run=${run.id}`
	}
	if (run.approvalUrl !== undefined) return `a person approves or refuses this deploy at ${run.approvalUrl}`
	return null
}

/**
 * Follow a run until it succeeds or fails, saying on stderr when it starts to wait for a person and where. Approval is
 * only a step: an approved run deploys, and its outcome is what this answers.
 */
export const followRun = async (
	read: (runId: string) => Promise<RunDto>,
	created: RunDto,
	options: { readonly intervalMs: number },
): Promise<RunDto> => {
	let run = created
	let said: string | null = null
	while (run.status !== 'succeeded' && run.status !== 'failed') {
		const hint = runHint(run)
		const line = hint === null ? `the run is ${run.status.replace('_', ' ')}` : hint
		if (line !== said) console.warn(line)
		said = line
		await Bun.sleep(options.intervalMs)
		run = await read(run.id)
	}
	const hint = runHint(run)
	if (hint !== null) console.warn(hint)
	return run
}

/**
 * Ask a person to approve a write instead of making it (ADR-0083 §8): stderr says where they decide it and, for a
 * secret, the value's fingerprint, computed here and compared with Control's; stdout prints the request. `secretValue`
 * is cut out of any failure that quotes it.
 */
const requestChange = async (client: ControlClient, flags: Flags, kind: string, input: JsonValue, secretValue?: string): Promise<void> => {
	let created: CreateApprovalRequestResponse
	try {
		created = await client.approvals.requests.create({ kind, input })
	} catch (error) {
		if (secretValue === undefined) throw error
		throw new Error(failureMessage(error, secretValue, 'secret value'))
	}
	await handRequest(client, flags, created, { routed: false, ...(secretValue === undefined ? {} : { secretValue }) })
}

/**
 * The exit code of a write that did not apply because it waits for a person (ADR-0083 §3): neither done nor failed.
 * sysexits' EX_TEMPFAIL, "not done now; it may be later".
 */
export const APPROVAL_PENDING_EXIT_CODE = 75

/** A write Control stored as a request for a person instead of making it; the process exits with `APPROVAL_PENDING_EXIT_CODE`. */
export class ApprovalPendingError extends Error {
	readonly exitCode = APPROVAL_PENDING_EXIT_CODE
}

/** What printing and following a request takes from a command's flags. */
export interface RequestOutput {
	readonly json: boolean
	readonly wait: boolean
}

/**
 * The request Control stored a write as (`approval_requested`), or null for any other answer. An answer whose data does
 * not read as a request is left as Control's refusal, whose message names the link.
 */
const routedRequest = (error: unknown): CreateApprovalRequestResponse | null => {
	if (!(error instanceof RpcError) || error.type !== APPROVAL_REQUESTED) return null
	const parsed = approvalRequestedSchema.safeParse(error.data)
	return parsed.success ? parsed.data : null
}

/**
 * Make a write; when Control stores it as a request for a person instead (D8, a protected environment), print the
 * request as `--request` does and, without `--wait`, fail with `ApprovalPendingError`. With `--wait` the request is
 * followed: an executed one answers null, anything else fails. `secretValue` is the value a secret write sent, whose
 * fingerprint is computed here.
 */
export const directWrite = async <T>(
	client: ControlClient,
	output: RequestOutput,
	write: () => Promise<T>,
	secretValue?: string,
): Promise<T | null> => {
	try {
		return await write()
	} catch (error) {
		const created = routedRequest(error)
		if (created === null) throw error
		await handRequest(client, output, created, { routed: true, ...(secretValue === undefined ? {} : { secretValue }) })
		return null
	}
}

/**
 * Print a request a person decides: for a secret, the value's fingerprint, computed here and compared with Control's;
 * then follow it with `--wait`, or print it. A routed write that did not execute fails.
 */
const handRequest = async (
	client: ControlClient,
	output: RequestOutput,
	created: CreateApprovalRequestResponse,
	options: { readonly routed: boolean; readonly secretValue?: string },
): Promise<void> => {
	if (options.secretValue !== undefined) {
		const fingerprint = fingerprintOf(options.secretValue)
		if (created.fingerprint !== fingerprint) {
			throw new Error(
				`Control answered the fingerprint ${created.fingerprint ?? '(none)'}, but the value sent has ${fingerprint}: `
					+ `refuse the request at ${created.url}, since what it holds is not the value you sent`,
			)
		}
		console.warn(`the value's fingerprint is ${fingerprint}: the person sees the same one beside the value's length on the page`)
	}
	if (output.wait) {
		const read = (id: string) => client.approvals.requests.get({ id })
		const result = await followRequest(read, await read(created.id), { intervalMs: WAIT_INTERVAL_MS, settleTimeoutMs: REQUEST_SETTLE_TIMEOUT_MS })
		emit(output, result, () => requestLine(result))
		if (options.routed && result.state !== 'executed') {
			throw new Error(requestHint(result) ?? `the request is ${result.state}`)
		}
		return
	}
	if (!options.routed) console.warn(`a person approves or refuses this request at ${created.url}`)
	emit(output, created, () => `${created.id}\t${created.state}\t${created.url}`)
	if (options.routed) {
		throw new ApprovalPendingError(
			`the change was not made: it waits for a person, who approves or refuses it at ${created.url}; `
				+ `hand them the link, and follow it with \`fabrika control requests get ${created.id} --wait\``,
		)
	}
}

const runRequests = async (verb: string | undefined, flags: Flags, env: Readonly<Record<string, string | undefined>>): Promise<void> => {
	if (verb !== 'get') throw new Error(`Unknown \`control requests\` verb: ${verb ?? '(missing)'}`)
	const id = flags.positional[1]
	if (id === undefined) throw new Error('`control requests get` needs the request id: fabrika control requests get <id>')
	const client = controlClient(flags, env)
	const read = (requestId: string) => client.approvals.requests.get({ id: requestId })
	const request = await read(id)
	const result = flags.wait
		? await followRequest(read, request, { intervalMs: WAIT_INTERVAL_MS, settleTimeoutMs: REQUEST_SETTLE_TIMEOUT_MS })
		: request
	const hint = requestHint(result)
	if (hint !== null && !flags.wait) console.warn(hint)
	emit(flags, result, () => requestLine(result))
}

/**
 * `access request-grant`: ask a person to give a principal one role of an application environment; `access request-key`:
 * ask a person for a key; `access request-people`: ask for a change of the people of one environment;
 * `access request-policy` and `request-policy-deletion`: ask for a named policy there, or for its deletion;
 * `access request-tools`: ask whether it serves its MCP tools; `access request-namespace` and `request-namespace-update`:
 * ask for its deployment namespace, or for a change of it; `access request-mail-rule` and `request-mail`: ask for a rule of
 * its outgoing mail, or for one of its messages to be sent; `access request-alert`, `request-webhook` and
 * `request-health-check`: ask what Operations reports of it, where to, and what it checks (ADR-0083 §8).
 */
const runAccess = async (
	verb: string | undefined,
	flags: Flags,
	env: Readonly<Record<string, string | undefined>>,
	input: SecretValueInput,
): Promise<void> => {
	if (flags.addressStdin && verb !== 'request-webhook') throw new Error('--address-stdin is taken only by access request-webhook')
	if (verb === 'request-key') return requestKey(flags, env)
	if (verb === 'request-people') return requestPeople(flags, env)
	if (verb === 'request-policy') return requestPolicy(flags, env)
	if (verb === 'request-policy-deletion') {
		const input = { appId: required(flags, 'app'), env: required(flags, 'env'), key: required(flags, 'key') }
		return requestChange(controlClient(flags, env), flags, 'policy.delete', input)
	}
	if (verb === 'request-tools') {
		const input = { appId: required(flags, 'app'), env: required(flags, 'env'), mcp: required(flags, 'serve') }
		return requestChange(controlClient(flags, env), flags, 'apps.environments.setMcp', input)
	}
	if (verb === 'request-mail-rule') return requestMailRule(flags, env)
	if (verb === 'request-mail') return requestMail(flags, env)
	if (verb === 'request-alert') return requestAlert(flags, env)
	if (verb === 'request-webhook') return requestWebhook(flags, env, input)
	if (verb === 'request-health-check') return requestHealthCheck(flags, env)
	if (verb === 'request-namespace') return requestNamespace(flags, env)
	if (verb === 'request-namespace-update') return requestNamespaceUpdate(flags, env)
	if (verb !== 'request-grant') throw new Error(`Unknown \`control access\` verb: ${verb ?? '(missing)'}`)
	const expiresIn = Number(required(flags, 'expires-in'))
	if (!Number.isSafeInteger(expiresIn) || expiresIn <= 0) throw new Error('--expires-in must be a positive whole number of seconds')
	const scope = optional(flags, 'scope')
	const separator = scope?.indexOf(':') ?? -1
	if (scope !== undefined && (separator <= 0 || separator === scope.length - 1)) {
		throw new Error("--scope names a value of the role's dimension: --scope=<dimension>:<value>")
	}
	const grant: JsonValue = {
		appId: required(flags, 'app'),
		env: required(flags, 'env'),
		principalId: required(flags, 'principal'),
		role: required(flags, 'role'),
		scope: scope === undefined ? null : { type: scope.slice(0, separator), value: scope.slice(separator + 1) },
		expiresAt: Math.floor(Date.now() / 1000) + expiresIn,
	}
	await requestChange(controlClient(flags, env), flags, 'iam.grants.create', grant)
}

const requestMailRule = async (flags: Flags, env: Readonly<Record<string, string | undefined>>): Promise<void> => {
	const action = oneOf(flags, 'action', ['pass', 'hold', 'drop', 'remove'])
	const scope = flags.values.has('scope') ? required(flags, 'scope') : undefined
	if (scope !== undefined && scope !== '*') throw new Error('--scope takes only `*`, every application; without it the rule is of --app and --env')
	const target = {
		appId: required(flags, 'app'),
		env: required(flags, 'env'),
		domain: required(flags, 'domain'),
		...(scope === undefined ? {} : { everyApplication: true }),
	}
	const control = controlClient(flags, env)
	if (action === 'remove') return requestChange(control, flags, 'mail.rules.remove', target)
	return requestChange(control, flags, 'mail.rules.set', { ...target, action })
}

const requestMail = async (flags: Flags, env: Readonly<Record<string, string | undefined>>): Promise<void> => {
	const action = oneOf(flags, 'action', ['release', 'requeue'])
	const input = { appId: required(flags, 'app'), env: required(flags, 'env'), messageId: required(flags, 'message') }
	await requestChange(controlClient(flags, env), flags, `mail.messages.${action}`, input)
}

const requestAlert = async (flags: Flags, env: Readonly<Record<string, string | undefined>>): Promise<void> => {
	const threshold = givenInteger(flags, 'threshold')
	await requestChange(controlClient(flags, env), flags, 'operations.alerts.set', {
		appId: required(flags, 'app'),
		env: required(flags, 'env'),
		alert: required(flags, 'alert'),
		enabled: oneOf(flags, 'action', ['on', 'off']) === 'on',
		...(threshold === undefined ? {} : { threshold }),
	})
}

/** The address is write-only, as a secret is: it comes in on stdin and nothing prints it. */
const requestWebhook = async (
	flags: Flags,
	env: Readonly<Record<string, string | undefined>>,
	input: SecretValueInput,
): Promise<void> => {
	for (const name of ['address', 'target']) {
		if (flags.values.has(name)) throw new Error(`\`access request-webhook\` takes no --${name}: pipe the address in on stdin with --address-stdin`)
	}
	const target = { appId: required(flags, 'app'), env: required(flags, 'env') }
	const channelId = given(flags, 'webhook')
	const alert = given(flags, 'alert')
	const action = flags.values.has('action') ? oneOf(flags, 'action', ['on', 'off', 'remove']) : undefined
	const control = controlClient(flags, env)
	if (action === 'remove') {
		if (alert !== undefined || flags.addressStdin) {
			throw new Error('--action=remove removes the whole webhook: it takes no --alert and no --address-stdin')
		}
		return requestChange(control, flags, 'operations.channels.remove', { ...target, channelId: required(flags, 'webhook') })
	}
	if (channelId === undefined && (alert === undefined || !flags.addressStdin)) {
		throw new Error('a new webhook needs --alert and --address-stdin; to change one, name it with --webhook')
	}
	if (channelId !== undefined && alert === undefined && action === undefined && !flags.addressStdin) {
		throw new Error('name what to change: --alert, --action or --address-stdin')
	}
	const address = flags.addressStdin ? await readPipedValue(input, WEBHOOK_ADDRESS) : undefined
	await requestChange(control, flags, 'operations.channels.set', {
		...target,
		...(channelId === undefined ? {} : { channelId }),
		...(alert === undefined ? {} : { alert }),
		...(action === undefined ? {} : { enabled: action === 'on' }),
		...(address === undefined ? {} : { target: address }),
	}, address)
}

/** The flags of a health check's numbers, by the field each sets. */
const HEALTH_CHECK_NUMBERS = {
	intervalSeconds: 'interval',
	timeoutSeconds: 'timeout',
	expectedStatus: 'status',
	failureThreshold: 'failures',
	recoveryThreshold: 'recoveries',
	staleAfterSeconds: 'stale-after',
} as const

const requestHealthCheck = async (flags: Flags, env: Readonly<Record<string, string | undefined>>): Promise<void> => {
	const target = { appId: required(flags, 'app'), env: required(flags, 'env') }
	const checkId = given(flags, 'check')
	const path = given(flags, 'path')
	const action = flags.values.has('action') ? oneOf(flags, 'action', ['on', 'off', 'remove']) : undefined
	const numbers: Record<string, number> = {}
	for (const [field, name] of Object.entries(HEALTH_CHECK_NUMBERS)) {
		const value = givenInteger(flags, name)
		if (value !== undefined) numbers[field] = value
	}
	const changes = {
		...(path === undefined ? {} : { path }),
		...numbers,
	}
	const control = controlClient(flags, env)
	if (action === 'remove') {
		if (Object.keys(changes).length > 0) throw new Error('--action=remove removes the whole check: it takes no setting of it')
		return requestChange(control, flags, 'operations.healthChecks.remove', { ...target, checkId: required(flags, 'check') })
	}
	if (checkId === undefined && path === undefined) throw new Error('a new health check needs --path; to change one, name it with --check')
	if (checkId !== undefined && action === undefined && Object.keys(changes).length === 0) {
		throw new Error('name what to change: --path, --action or one of its numbers')
	}
	await requestChange(control, flags, 'operations.healthChecks.set', {
		...target,
		...(checkId === undefined ? {} : { checkId }),
		...changes,
		...(action === undefined ? {} : { enabled: action === 'on' }),
	})
}

/** A flag that may be left out; given empty (an unset shell variable), it is refused instead of passed over. */
const given = (flags: Flags, name: string): string | undefined => flags.values.has(name) ? required(flags, name) : undefined

const givenInteger = (flags: Flags, name: string): number | undefined => {
	const value = given(flags, name)
	return value === undefined ? undefined : positiveInteger(value, name)
}

const oneOf = (flags: Flags, name: string, values: readonly string[]): string => {
	const value = required(flags, name)
	if (!values.includes(value)) throw new Error(`--${name} must be one of: ${values.join(', ')}`)
	return value
}

const requestNamespace = async (flags: Flags, env: Readonly<Record<string, string | undefined>>): Promise<void> => {
	const { id, exclusiveAppId, ...plan } = namespacePlan(flags)
	const appId = required(flags, 'app')
	if (exclusiveAppId !== undefined && exclusiveAppId !== appId) throw new Error('--exclusive-app can only be the --app the namespace is asked for')
	const resource = flags.values.has('resource') ? required(flags, 'resource') : undefined
	const input = {
		appId,
		env: plan.env,
		namespaceId: id,
		preset: plan.preset,
		...(exclusiveAppId === undefined ? {} : { exclusive: true }),
		...(plan.options === undefined ? {} : { options: plan.options }),
		...(resource === undefined ? {} : { resource }),
	}
	await requestChange(controlClient(flags, env), flags, resource === undefined ? 'namespaces.create' : 'namespaces.adopt', input)
}

const requestNamespaceUpdate = async (flags: Flags, env: Readonly<Record<string, string | undefined>>): Promise<void> => {
	const source = optional(flags, 'proxy-source')
	const postgres = postgresOption(flags)
	if (source !== undefined && source !== 'current') {
		throw new Error('--proxy-source takes only `current`: the source this control plane deploys new placements from')
	}
	if ((source === undefined) === (postgres === undefined)) {
		throw new Error('name one change: --proxy-source=current, or --postgres-type with --postgres-profile')
	}
	await requestChange(controlClient(flags, env), flags, 'namespaces.update', {
		appId: required(flags, 'app'),
		env: required(flags, 'env'),
		namespaceId: required(flags, 'namespace'),
		change: postgres === undefined ? { proxySource: 'current' } : { postgres },
	})
}

/** The file holds only the lists of changes: the application and the environment come from the flags, so one cannot hide in it. */
const requestPeople = async (flags: Flags, env: Readonly<Record<string, string | undefined>>): Promise<void> => {
	const target = { appId: required(flags, 'app'), env: required(flags, 'env') }
	const { path, value } = await fileArgument(flags)
	const parsed = z.record(jsonValueSchema).safeParse(value)
	if (!parsed.success) throw new Error(`${path} must be a JSON object of changes: invite, accounts, give, change, remove, mail`)
	const changes = parsed.data
	if ('appId' in changes || 'env' in changes) {
		throw new Error(`${path} names the changes only: give the application and environment as --app and --env`)
	}
	await requestChange(controlClient(flags, env), flags, 'people', { ...changes, ...target })
}

const requestPolicy = async (flags: Flags, env: Readonly<Record<string, string | undefined>>): Promise<void> => {
	const permissions = flags.repeated.get('action') ?? []
	if (permissions.length === 0) throw new Error('--action is required: each action the policy allows, e.g. --action=notes.read --action=notes.write')
	const description = optional(flags, 'description')
	await requestChange(controlClient(flags, env), flags, 'policy', {
		appId: required(flags, 'app'),
		env: required(flags, 'env'),
		key: required(flags, 'key'),
		name: required(flags, 'name'),
		...(description === undefined ? {} : { description }),
		permissions: [...permissions],
	})
}

/**
 * `access request-key`: a key pair made in memory, whose public half goes with the request and whose private half opens
 * the key IAM encrypted to it. The private key is never exported or written, so the key is fetched in this run or never.
 */
const requestKey = async (flags: Flags, env: Readonly<Record<string, string | undefined>>): Promise<void> => {
	const actions = flags.repeated.get('action') ?? []
	if (actions.length === 0) throw new Error('--action is required: each action the key holds, e.g. --action=deploy.trigger --action=deploy.read')
	const expiresIn = Number(required(flags, 'expires-in'))
	if (!Number.isSafeInteger(expiresIn) || expiresIn <= 0) throw new Error('--expires-in must be a positive whole number of seconds')
	const appId = required(flags, 'app')
	const label = required(flags, 'label')
	if (!flags.wait) {
		throw new Error(
			'`control access request-key` needs --wait: the private key that opens the issued key lives only in this process, so the key cannot be fetched later',
		)
	}
	const pair = await generateKeyPair(REQUESTED_KEY_JWE.alg, { crv: 'P-256' })
	const exported = await exportJWK(pair.publicKey)
	if (typeof exported.x !== 'string' || typeof exported.y !== 'string') throw new Error('could not export the public key')
	const publicKey: RecipientPublicKey = { kty: 'EC', crv: 'P-256', x: exported.x, y: exported.y }
	const client = controlClient(flags, env)
	const created = await client.approvals.requests.create({
		kind: 'iam.apiKeys.provision',
		input: { appId, label, actions: [...actions], expiresAt: Math.floor(Date.now() / 1000) + expiresIn, publicKey },
	})
	console.warn(`a person approves or refuses this request at ${created.url}`)
	console.warn(`the public key's thumbprint is ${recipientKeyThumbprint(publicKey)}: the person sees the same one on the page`)
	const read = (id: string) => client.approvals.requests.get({ id })
	const settled = await followRequest(read, await read(created.id), {
		intervalMs: WAIT_INTERVAL_MS,
		settleTimeoutMs: REQUEST_SETTLE_TIMEOUT_MS,
		unsettled: (request, minutes) =>
			`the request is still ${request.state} after ${minutes} minutes, and this process stops waiting: no other process can fetch the key, `
			+ 'since the private key that opens it lived only here; a key nobody fetched is revoked at its delivery deadline, so ask again',
	})
	if (settled.state !== 'executed') throw new Error(requestHint(settled) ?? `the request is ${settled.state}`)
	const { jwe } = await client.approvals.requests.fetchKey({ id: created.id })
	const { plaintext } = await compactDecrypt(jwe, pair.privateKey, {
		keyManagementAlgorithms: [REQUESTED_KEY_JWE.alg],
		contentEncryptionAlgorithms: [REQUESTED_KEY_JWE.enc],
	})
	const key = new TextDecoder().decode(plaintext)
	emit(flags, { requestId: created.id, key }, () => key)
}

const requestLine = (request: ApprovalRequestDto): string => `${request.id}\t${request.kind}\t${request.appId}\t${request.env}\t${request.state}`

/** What stderr says about a request beside its row: where a person decides it, or why it did not run. */
export const requestHint = (request: ApprovalRequestDto): string | null => {
	switch (request.state) {
		case 'pending':
			return request.url === undefined ? 'the request waits for a person' : `a person approves or refuses this request at ${request.url}`
		case 'rejected':
			return 'a person refused this request; nothing changed'
		case 'expired':
			return 'nobody approved or refused this request before its deadline, so it expired; nothing changed'
		case 'failed':
		case 'stale':
		case 'unknown':
			return request.error === undefined ? `the request is ${request.state}` : `the request is ${request.state}: ${request.error}`
		case 'approved':
		case 'executing':
			return `the request is ${request.state}`
		case 'executed':
			return null
	}
}

/**
 * How long `requests get --wait` follows a request once a person decided it. Waiting is bounded by the request's deadline,
 * but an `unknown` outcome lasts until Control settles it, which a Control without the request's kind never does. Longer than
 * Control takes to fail a deploy it recorded and never queued: 30 minutes, found by a pass every five.
 */
const REQUEST_SETTLE_TIMEOUT_MS = 40 * 60_000

/** A failed read worth repeating: the request never arrived, or Control or a hop before it failed (5xx). */
const transientFailure = (error: unknown): string | null => {
	if (!(error instanceof RpcError) || error.httpStatus === undefined) return null
	if (error.httpStatus === 0) return 'a network error'
	return error.httpStatus >= 500 ? `HTTP ${error.httpStatus}` : null
}

/**
 * Follow a request until it settles, saying each stage once on stderr; what it ended as is what this answers. Once it is
 * no longer pending, it stops with an error after `settleTimeoutMs`, which `unsettled` words. A read that fails on the way
 * or with a 5xx is repeated at the next interval while the wait lasts: until the deadline of a pending request, and
 * until `settleTimeoutMs` of a decided one.
 */
export const followRequest = async (
	read: (id: string) => Promise<ApprovalRequestDto>,
	first: ApprovalRequestDto,
	options: {
		readonly intervalMs: number
		readonly settleTimeoutMs: number
		readonly unsettled?: (request: ApprovalRequestDto, minutes: number) => string
	},
): Promise<ApprovalRequestDto> => {
	let request = first
	let said: string | null = null
	let decidedAt: number | null = null
	while (!isFinalApprovalRequestState(request.state)) {
		if (request.state !== 'pending') {
			decidedAt ??= Date.now()
			if (Date.now() - decidedAt >= options.settleTimeoutMs) {
				const minutes = Math.round(options.settleTimeoutMs / 60_000)
				throw new Error(
					options.unsettled?.(request, minutes)
						?? `the request is still ${request.state} after ${minutes} minutes; Control keeps following it: fabrika control requests get ${request.id}`,
				)
			}
		}
		const line = requestHint(request) ?? `the request is ${request.state}`
		if (line !== said) console.warn(line)
		said = line
		await Bun.sleep(options.intervalMs)
		try {
			request = await read(request.id)
		} catch (error) {
			const transient = transientFailure(error)
			const waitEndsAt = decidedAt === null ? request.deadline * 1000 : decidedAt + options.settleTimeoutMs
			if (transient === null || Date.now() >= waitEndsAt) throw error
			console.warn(`could not read the request (${transient}); reading it again`)
		}
	}
	const hint = requestHint(request)
	if (hint !== null) console.warn(hint)
	return request
}

/**
 * `command` is the group (`key`, `apps`, `runs`, `requests`, `register`, `deploy`); the verb, where a group has
 * one, is the first positional word after it. `provider` reaches here only to label an envelope.
 */
/** Whether a command takes `--request`: only the writes it routes through an approval request. */
const takesRequest = (command: string | undefined, positional: readonly string[]): boolean =>
	command === 'apps' && (
		((positional[0] === 'secrets' || positional[0] === 'variables') && (positional[1] === 'put' || positional[1] === 'delete'))
		|| (positional[0] === 'environments' && positional[1] === 'delete')
		|| positional[0] === 'delete'
	)

export const runControlCli = async (
	command: string | undefined,
	argv: readonly string[],
	provider?: string,
	env: Readonly<Record<string, string | undefined>> = process.env,
	input: SecretValueInput = processStdin,
): Promise<void> => {
	try {
		const flags = parseControlFlags(argv)
		const verb = flags.positional[0]
		if (flags.request && !takesRequest(command, flags.positional)) {
			throw new Error(
				'--request is taken only by apps secrets put|delete, apps variables put|delete, apps environments delete and apps delete; anywhere else it would be ignored and the write made directly',
			)
		}
		switch (command) {
			case undefined:
				console.info(USAGE)
				return
			case 'auth':
				if (verb !== 'device') throw new Error(`Unknown \`control auth\` verb: ${verb ?? '(missing)'}`)
				await runAuthDevice(flags, env)
				return
			case 'key':
				if (verb !== 'issue') throw new Error(`Unknown \`control key\` verb: ${verb ?? '(missing)'}`)
				await runKeyIssue(flags, env)
				return
			case 'apps':
				await runApps(verb, flags, provider, env, input)
				return
			case 'runs':
				await runRuns(verb, flags, env)
				return
			case 'namespaces':
				await runNamespaces(verb, flags, env)
				return
			case 'requests':
				await runRequests(verb, flags, env)
				return
			case 'access':
				await runAccess(verb, flags, env, input)
				return
			case 'register':
				await runRegister(flags, provider, env, input)
				return
			case 'deploy':
				await runDeploy(flags, env)
				return
			case 'external-apps':
				await runExternalApps(verb, flags, env)
				return
			case 'oauth-clients':
				await runOAuthClients(verb, flags, env)
				return
			case 'dump':
				await runDump(flags, env)
				return
			default:
				throw new Error(`Unknown control command: ${command}\n\n${USAGE}`)
		}
	} catch (error) {
		if (error instanceof ApprovalPendingError) throw error
		// An RPC denial is an ANSWER, not a transport fault; keep its type so a caller can tell "the
		// control plane said no" from "the control plane was unreachable".
		const message = error instanceof RpcError ? `${error.type}: ${error.message}` : error instanceof Error ? error.message : String(error)
		throw new Error(withoutProvisioningKey(withoutControlKey(message, env), env))
	}
}

export { USAGE as CONTROL_USAGE }
