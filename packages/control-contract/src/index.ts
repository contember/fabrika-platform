import type { EndpointKind, EndpointMethod } from '@fabrika/auth-core'
import type {
	JsonValue,
	ProviderDataJurisdictionReport,
	ProviderEnvelope,
	ProviderJurisdictionException,
	ProviderJurisdictionSetting,
} from '@fabrika/provider-contract'
import { z } from 'zod'
import type { ApprovalPlanCoverageDto } from './approval-plans.js'
import type { ApprovalCategory, ApprovalPolicy, ApprovalSettings, ReviewReason, StepUpMode } from './approval-policy.js'
import type { ApprovalStepUp } from './approval-step-up.js'
import type { GitHubAccountLinkingDto } from './github-accounts.js'

export * from './access.js'
export * from './builder-bootstrap.js'
export * from './builder-connections.js'
export * from './builder-pairing.js'
export * from './cli-access.js'
export * from './mail.js'
export * from './mcp-access.js'

export type { JsonValue }

/** A plain list response. */
export interface ListResponse<T> {
	items: T[]
}

/** A keyset-paginated list. */
export interface CursorList<T> {
	items: T[]
	nextCursor: string | null
}

export type ProviderEnvelopeDto = ProviderEnvelope

/** What the console needs to know about the installation it runs in. */
export interface InstallationDto {
	/** The id of the one provider bundle this installation composes (ADR-0011). */
	readonly provider: string
	/**
	 * Who keeps the app secret values (ADR-0004): `provider`, its own store, which keeps them per environment, so no
	 * value is for all environments (a `dev` environment's stay in the vault); `vault`, Control's vault. Absent from a
	 * Control released before it: read it as `vault`.
	 */
	readonly secretValuesKeptBy?: SecretValuesKeeper
}

export type SecretValuesKeeper = 'provider' | 'vault'

/**
 * The console actions the caller's verified token holds, in the shape of an application's caller document. The
 * console shows and hides by it; it decides nothing, because every procedure checks its own action.
 */
export interface ConsoleAccessDto {
	/** Null for a credential bound to no principal. */
	readonly principal: { readonly id: string; readonly label: string } | null
	/** The actions held as a global grant, so in every scope value. */
	readonly global: readonly string[]
	/** Each scope value the caller holds an action in, with those actions; sorted by dimension, then value. */
	readonly scopes: readonly ConsoleScopedActionsDto[]
}

export interface ConsoleScopedActionsDto {
	readonly type: string
	readonly value: string
	readonly actions: readonly string[]
}

export interface GitHubSourceRepositoryDto {
	readonly owner: string
	readonly name: string
}

/** A repository a connection's GitHub App installation can read, as onboarding offers it. */
export interface OnboardingRepositoryDto {
	readonly owner: string
	readonly name: string
	/** `https://github.com/<owner>/<name>`, what `register` takes. */
	readonly repoUrl: string
	readonly private: boolean
	readonly archived: boolean
	readonly defaultBranch: string
	/** The applications already registered from this repository; a monorepo may back several. */
	readonly appIds: readonly string[]
}

/** One connection's installation and the repositories it can read. */
export interface OnboardingConnectionRepositoriesDto {
	readonly connectionId: string
	/** The account the installation belongs to: an organization or a personal account. */
	readonly owner: string
	readonly repositories: readonly OnboardingRepositoryDto[]
	/** The installation holds more repositories than one listing returns. */
	readonly truncated: boolean
	/** Why GitHub did not list this installation's repositories; `null` when it did. */
	readonly error: string | null
}

export interface OnboardingRepositoriesResponse {
	readonly connections: readonly OnboardingConnectionRepositoriesDto[]
}

export interface InspectOnboardingRepositoryRequest {
	readonly owner: string
	readonly name: string
}

/** What registration derives from a repository's default branch; nothing of it is evaluated. */
export interface OnboardingRepositoryInspectionDto {
	readonly owner: string
	readonly name: string
	readonly defaultBranch: string
	/** Every `fabrika.config.ts` at the head of the default branch, the repository root's first. */
	readonly configPaths: readonly string[]
}

/** Who owns a connection's GitHub App: an organization, or a personal account. */
export type GitHubSourceOwnerType = 'Organization' | 'User'

/**
 * The webhook events a source connection's App may subscribe to. `push` triggers deploys and is required;
 * `pull_request` and `check_run` drive the access check on a pull request. Control refuses an App subscribed to any other.
 */
export const GITHUB_SOURCE_APP_EVENTS = ['push', 'pull_request', 'check_run'] as const

export type GitHubSourceAppEvent = (typeof GITHUB_SOURCE_APP_EVENTS)[number]

/**
 * Whether Control posts the access check on the pull requests of a connection's repositories: `on`; `off`, the App
 * lacks Checks write or the `pull_request` event (an App made before the check, or one its operator opted out by
 * removing them); `awaiting_acceptance`, the App asks for them and the installation's owner has not accepted yet.
 */
export type GitHubCheckRunsState = 'on' | 'off' | 'awaiting_acceptance'

/**
 * What GitHub last told Control of a connection's installation: `active`; `suspended`, its account's owner suspended it
 * and GitHub mints no token until it is unsuspended; `deleted`, the App was uninstalled, and no installation that
 * replaces it is this connection's. Either of the two needs repair, since every deploy of the connection fails.
 */
export type GitHubInstallationState = 'active' | 'suspended' | 'deleted'

export interface GitHubSourceConnectionAppDto {
	readonly id: number
	readonly slug: string
	readonly htmlUrl: string
	readonly public: boolean
	readonly owner: {
		readonly login: string
		readonly type: GitHubSourceOwnerType
	}
	/** What Control uses of the App: deploy tokens read contents; Checks write is reported when the App holds it. */
	readonly permissions: {
		readonly contents: 'read'
		readonly checks?: 'write'
	}
	/** The events the App was verified subscribed to. */
	readonly events: readonly GitHubSourceAppEvent[]
}

export interface GitHubSourceConnectionInstallationDto {
	readonly id: number
	readonly accountLogin: string
	readonly repositorySelection: 'all' | 'selected'
	readonly verifiedRepositories: readonly GitHubSourceRepositoryDto[]
	/** Absent from a Control older than the installation state, which reads as `active`. */
	readonly state?: GitHubInstallationState
}

interface GitHubSourceConnectionBaseDto {
	readonly provider: string
	readonly kind: 'github-app'
}

export interface GitHubSourceConnectionAnonymousDto extends GitHubSourceConnectionBaseDto {
	readonly state: 'anonymous'
}

export interface GitHubSourceConnectionUnavailableDto extends GitHubSourceConnectionBaseDto {
	readonly state: 'unavailable'
}

export interface GitHubSourceConnectionSetupPendingDto extends GitHubSourceConnectionBaseDto {
	readonly state: 'setup-pending'
	readonly connectionId: string
	readonly phase: 'starting' | 'awaiting-manifest-callback' | 'persisting' | 'activating'
	/** Present only while the same-origin manifest handoff can be resumed. */
	readonly continuePath?: string
	/** Present while a handoff link for an organization owner is outstanding: when it, and the setup, expire. */
	readonly handoff?: { readonly expiresAt: number }
}

export interface GitHubSourceConnectionInstallationRequiredDto extends GitHubSourceConnectionBaseDto {
	readonly state: 'installation-required'
	readonly connectionId: string
	readonly app: GitHubSourceConnectionAppDto
	readonly installationUrl: string
}

/**
 * The query parameter Control's GitHub setup URL adds when it sends the browser to the console's source page. It reports
 * what that one return from GitHub found; the page still reads the connection state from the API.
 */
export const GITHUB_SETUP_OUTCOME_PARAM = 'github-setup'

export type GitHubSetupOutcome = 'connected' | 'approval-requested' | 'unverified'

export interface GitHubSourceConnectionConnectedDto extends GitHubSourceConnectionBaseDto {
	readonly state: 'connected'
	readonly connectionId: string
	readonly app: GitHubSourceConnectionAppDto
	readonly installation: GitHubSourceConnectionInstallationDto
	readonly checkRuns: GitHubCheckRunsState
	/** Whether the App links people's GitHub accounts (ADR-0083); absent from a Control older than the linking. */
	readonly accountLinking?: GitHubAccountLinkingDto
}

export type GitHubSourceConnectionWorkflowDto = Exclude<GitHubSourceConnectionStatusDto, GitHubSourceConnectionConnectedDto>

export * from './github-accounts.js'
export * from './source-connection-list.js'

export interface GitHubSourceConnectionListInput {
	readonly cursor?: string
	readonly limit?: number
}

/** A listed connection: connected, or one whose stored state Control cannot describe. */
export type GitHubSourceConnectionListItemDto = GitHubSourceConnectionConnectedDto | GitHubSourceConnectionRepairRequiredDto

export interface GitHubSourceConnectionListResponse {
	readonly items: readonly GitHubSourceConnectionListItemDto[]
	readonly nextCursor: string | null
	/** The one global non-connected workflow state, when present. */
	readonly workflow: GitHubSourceConnectionWorkflowDto | null
}

export interface GitHubSourceConnectionRepairRequiredDto extends GitHubSourceConnectionBaseDto {
	readonly state: 'repair-required'
	readonly connectionId: string
	/** `stored-state-invalid` appears only on a listed connection whose stored record Control cannot read. */
	readonly reason: 'interrupted-setup' | 'credential-activation' | 'installation-verification' | 'rate-limited' | 'stored-state-invalid'
	readonly app?: GitHubSourceConnectionAppDto
}

/** Browser-safe setup state. It never carries a private key, webhook secret, token, or source RPC key. */
export type GitHubSourceConnectionStatusDto =
	| GitHubSourceConnectionAnonymousDto
	| GitHubSourceConnectionUnavailableDto
	| GitHubSourceConnectionSetupPendingDto
	| GitHubSourceConnectionInstallationRequiredDto
	| GitHubSourceConnectionConnectedDto
	| GitHubSourceConnectionRepairRequiredDto

export interface StartGitHubSourceConnectionRequest {
	/** The App owner's login: the organization's, or the personal account's when `ownerType` is `User`. */
	readonly organization: string
	/**
	 * Absent means `Organization`. GitHub creates a personal account's App on whichever account is signed in, so the
	 * person who continues the setup must be signed in to GitHub as that account.
	 */
	readonly ownerType?: GitHubSourceOwnerType
	readonly appName: string
	readonly visibility: 'private' | 'public'
	readonly repositories: readonly GitHubSourceRepositoryDto[]
}

export interface StartGitHubSourceConnectionResponse {
	readonly connectionId: string
	/** Same-origin path that starts the GitHub manifest handoff. */
	readonly continuePath: string
}

export interface GitHubSourceConnectionHandoffInput {
	readonly connectionId: string
	/** How long the link stays usable: 600 to 86400 seconds, 3600 when omitted. It holds the one setup slot that long. */
	readonly expiresInSeconds?: number
}

/** The setup that was cancelled before GitHub created its App. */
export interface GitHubSourceConnectionCancelDto {
	readonly connectionId: string
}

/**
 * The connection Control removed with its stored App credential, webhook secret and client secret. The GitHub App and
 * its installation stay on GitHub until the account's owner deletes them there.
 */
export interface GitHubSourceConnectionRemoveDto {
	readonly connectionId: string
	readonly owner: string
}

/**
 * A link for an owner of the organization who has no console session: opening it posts the manifest, and the owner
 * creates and installs the App from their own browser. Shown once; a new one replaces it.
 */
export interface GitHubSourceConnectionHandoffDto {
	readonly connectionId: string
	/** Absolute URL on the console's origin; it carries the token, so treat it as a secret. */
	readonly url: string
	/** Unix seconds after which the link, and the setup it belongs to, expire. */
	readonly expiresAt: number
}

/** One redacted line of deploy output: the runner's NDJSON log line and the control API's view of it. */
export const runLogLineSchema = z.object({
	ts: z.number().finite(),
	stream: z.enum(['stdout', 'stderr', 'meta']),
	text: z.string(),
})

export type RunLogLine = z.infer<typeof runLogLineSchema>

/** Backward-compatible short name for browser consumers. */
export type LogLine = RunLogLine

export interface SetSecretValueRequest {
	value: string
	env?: string | null
}

export interface AppDto {
	id: string
	repoUrl: string
	defaultBranch: string
	workerDir: string | null
	buildCmd: string | null
	configPath: string | null
	githubConnectionId?: string | null
	githubInstallationId: number | null
	/**
	 * The IAM principal to ask about the application; null while nobody is named, absent from a Control released before
	 * it. It grants nothing, no check reads it, and Control does not look the id up. `apps.get` answers it to a person and
	 * to an OAuth client acting for one, never to a service or builder key, and a builder's receipt never holds it: a released builder parses
	 * both strictly. Every other answer holds it for any caller who manages the application.
	 */
	ownerId?: string | null
	createdAt: number
}

export interface AppOptionalFields {
	defaultBranch?: string
	workerDir?: string | null
	buildCmd?: string | null
	configPath?: string | null
	/** Must equal the installation of the repository owner's GitHub connection. */
	githubInstallationId?: number | null
	/** Bind the app to the repository owner's GitHub connection (one per owner). */
	resolveInstallationId?: boolean
}

export interface UpdateAppRequest extends AppOptionalFields {
	repoUrl?: string
	/** `null` removes the owner; absent keeps it. */
	ownerId?: string | null
}

/**
 * `dev` follows the workspace bound to it through its launcher, without a run (ADR-0049); at most one per application,
 * never protected and never production. Every other environment is `standard`.
 */
export const APP_ENV_KINDS = ['standard', 'dev'] as const

export type AppEnvKind = (typeof APP_ENV_KINDS)[number]

/**
 * Which clients an environment serves its application's MCP tools to (ADR-0109): `off` none, `cli` a person's agent
 * signed in on the command line.
 */
export const ENVIRONMENT_MCP_MODES = ['off', 'cli'] as const

export type EnvironmentMcpMode = (typeof ENVIRONMENT_MCP_MODES)[number]

export interface SetEnvironmentMcpRequest {
	appId: string
	env: string
	mcp: EnvironmentMcpMode
}

export interface SetEnvironmentMcpResponse extends AppEnvDto {
	/** Present when the change committed but Control could not record its audit entry; it names a log reference. */
	readonly warning?: string
}

/**
 * The error type of a data operation, a data read or a suspension Control refuses because the environment keeps its data
 * in Postgres through Hyperdrive (`AppEnvDto.storage`): no ops channel reaches it, and its cluster is its operator's.
 * Answered with 409; the message says what to do instead, so a client that does not know this type still shows it.
 */
export const OPERATOR_DATABASE_REFUSAL = 'operator_database'

export interface AppEnvDto {
	appId: string
	env: string
	kind: AppEnvKind
	domain: string | null
	publicOrigin: string | null
	/** The exact origins whose pages may call this environment's cross-origin endpoints (ADR-0022); empty lists none. */
	crossOrigins: string[]
	triggerRef: string | null
	/** An MCP authoring target (ADR-0049): users with `source.workspace.*` grants may edit and deploy it. */
	authoring: boolean
	/** A widening of access waits for a human's approval here (ADR-0050); `prod` is protected by default. */
	protected: boolean
	/**
	 * The kinds of change that wait for a person while the environment is protected (ADR-0083), in `APPROVAL_CATEGORIES`
	 * order; `DEFAULT_APPROVAL_CATEGORIES` unless someone chose otherwise.
	 */
	approvalCategories: ApprovalCategory[]
	/** What lets a change of each category through while the environment is protected (ADR-0083 §3); `STRICT_POLICY` unless someone chose otherwise. */
	approvalPolicy: ApprovalPolicy
	/** The settings beside the modes (ADR-0083 §2); `STRICT_SETTINGS` unless someone chose otherwise. */
	approvalSettings: ApprovalSettings
	/** The run whose snapshot is this environment's active access; null until a run publishes one. */
	publishedRunId: string | null
	/**
	 * The published snapshot's steps off the paved road, grouped by the site or migration that takes them: the reach its
	 * sites declare and the database code its migrations declare. Listed whether or not the environment is protected.
	 */
	deviationSubjects: DeviationSubjectDto[]
	/** The published snapshot's endpoints as the outside reaches them, most exposed first; empty until a run publishes one. */
	surface: SurfaceEndpointDto[]
	/**
	 * The published snapshot's roles and what each action of theirs reaches; empty until a run publishes one. Absent from
	 * a Control released before it.
	 */
	accessMap?: AccessMapDto
	/**
	 * The `@fabrika/app` release the published snapshot pins; absent while nothing is published, for a snapshot published
	 * before Control recorded it, and from a Control released before this field.
	 */
	framework?: string
	/**
	 * When Control took the environment offline (`apps.environments.suspend`), in Unix seconds; absent while it serves,
	 * and from a Control released before it.
	 */
	suspendedAt?: number
	/** Which clients the environment serves its MCP tools to; absent from a Control released before it, which serves none. */
	mcp?: EnvironmentMcpMode
	/**
	 * Where the published snapshot keeps the environment's data, when not in its provider's default storage: `postgres`
	 * for an application on Postgres through Hyperdrive on Cloudflare. Its data lives in the operator's cluster, so
	 * Control serves no data view, maintenance, backup, restore, import, files relocation or suspension of it. Absent
	 * otherwise, while nothing is published, and from a Control released before this field.
	 */
	storage?: 'postgres'
	namespaceId: string | null
	provider: string
	target: ProviderEnvelopeDto
	artifact: ProviderEnvelopeDto
	createdAt: number
}

/** Every application environment of the installation in one answer: what Control knows of each (`fleet.list`). */
export interface FleetDto {
	platform: {
		/** The platform's own release. */
		release: string
		/** The oldest framework minor this platform deploys, `<major>.<minor>` (ADR-0062). */
		floor: string
	}
	/** By application, then environment. */
	items: FleetEnvironmentDto[]
	/** Namespaces that keep a dev sandbox host though no `dev` environment is a member of them. */
	orphanedSandboxHosts: string[]
}

/**
 * Where a pinned framework release stands in the platform's window: `current` pins the platform's own minor, `behind` an
 * older one, `floor` the oldest one, which the next release may drop, and `refused` one the platform deploys no more.
 */
export type FrameworkStanding = 'current' | 'behind' | 'floor' | 'refused'

export interface FleetEnvironmentDto {
	appId: string
	env: string
	kind: AppEnvKind
	domain: string | null
	publicOrigin: string | null
	protected: boolean
	/** An MCP authoring target (ADR-0049). */
	authoring: boolean
	/** `AppDto.ownerId` of the application. */
	ownerId: string | null
	namespaceId: string | null
	createdAt: number
	/** When Control took the environment offline, in Unix seconds; absent while it serves. */
	suspendedAt?: number
	/** The run whose snapshot is the environment's active access; null until a run publishes one. */
	published: FleetRunDto | null
	/**
	 * The run that deployed the environment last, which need not be the published one; it may have failed at a later step.
	 * Null also for a recreated environment that only its deleted predecessor's runs deployed.
	 */
	lastRelease: FleetRunDto | null
	/**
	 * The published framework release; null while nothing is published, for a snapshot that does not name one, and for
	 * one that a Control from before this field published.
	 */
	framework: { release: string; standing: FrameworkStanding } | null
	/**
	 * Where the published snapshot keeps the environment's data, when not in its provider's default storage: `postgres`
	 * for an application on Postgres through Hyperdrive on Cloudflare, whose backups are its cluster operator's. Absent
	 * otherwise, while nothing is published, and from a Control released before this field.
	 */
	storage?: 'postgres'
	/** The environment's sandboxes; null for one that is not `dev`. */
	sandboxes: FleetSandboxesDto | null
	/** The workspaces not abandoned that author the environment, and when the oldest was created. */
	workspaces: { open: number; oldestCreatedAt: number | null }
	/**
	 * The platform's own backups: absent for a caller without a global `data.read`, null where the provider's data is not
	 * Control's to back up, and for an environment on `storage: 'postgres'`, whose cluster operator backs it up. `daily`: the
	 * daily schedule covers the environment, which has a domain, a published run and no opt-out. It stays true for a published
	 * contract with no data to back up, which this list does not read.
	 */
	backup?: { lastSucceededAt: number | null; daily: boolean } | null
}

export interface FleetRunDto {
	runId: string
	commitSha: string | null
	/** As in `RunDto.actor`. */
	actor: string | null
	finishedAt: number | null
}

export interface FleetSandboxesDto {
	creating: number
	ready: number
	removing: number
	/** How many of the `ready` ones are parked. */
	parked: number
	/** When the longest idle one was last used; null without a sandbox. */
	oldestActivityAt: number | null
}

/**
 * A contract's access read by role: each role and the actions it holds, and, once per action, the endpoints that require
 * it and the tables it reaches. Actions are listed once, so a large contract does not repeat its endpoints per role.
 */
export interface AccessMapDto {
	roles: AccessMapRoleDto[]
	/** Every action a role holds, by name, in name order. */
	actions: AccessMapActionDto[]
	/** The endpoints any member reaches, whatever role it holds, by path. */
	memberEndpoints: AccessMapEndpointDto[]
	/**
	 * The application owns its database (ADR-0098): the platform reads none of its data reach, so no action lists tables
	 * or files. Absent otherwise, and from a Control released before it.
	 */
	ownsDatabase?: true
	/**
	 * The label and description of each role that declares one, by role key. Beside `roles`, not in them: a pending
	 * approval request holds its roles to what they give, and words give nothing. Absent when no role declares any.
	 */
	roleWords?: Record<string, { label?: string; description?: string }>
}

/** A role that the holder of another gives others, or that whoever they give one gives in turn. */
export interface GivenOnRoleDto {
	role: string
	/** The dimension a membership role is granted in; null for an application-wide role. */
	scope: string | null
	/** Only in places they create; absent otherwise. */
	created?: true
	/** What it lets its holder do, one held through a relation with its relation. */
	may: string[]
}

export interface AccessMapRoleDto {
	role: string
	/** The dimension a membership role is granted in; null for an application-wide role, granted globally. */
	scope: string | null
	/** The roles whose holders assign it in a value of `scope`; empty for an application-wide role. */
	assignableBy: string[]
	/** The dimensions whose new values grant it to their creator, in name order. */
	creatorOf: string[]
	/** An external principal may hold it (ADR-0051). */
	external: boolean
	/** The roles its holder may give others; absent when there is none, and from a Control released before it. */
	mayGive?: GivenOnRoleDto[]
	/** The roles that creating a place gives its creator there, for its holder and whom they give a role; absent when none does. */
	mayCreate?: GivenOnRoleDto[]
	/** Its holder also gives and takes any application-wide role whose every action they hold, by whatever role; absent otherwise. */
	managesPeople?: true
	/** The actions it grants, in name order. */
	actions: string[]
	/** The actions its holder holds at each node a row of the relation names them at, by relation, in name order. */
	via: { relation: string; dimension: string; actions: string[]; conferredBy: string[] }[]
}

/** An endpoint a role's holder may call: `access` says where its action must be held (`on deal`, `app-wide`). */
export interface AccessMapEndpointDto {
	id: string
	method: EndpointMethod
	path: string
	access: string
	/** The callers among role holders: `human` (a person), `machine` (a script's key). */
	callers: string[]
	/** `live` when only a signed-in browser session calls it, never the person's own key (ADR-0104). Absent otherwise. */
	session?: 'live'
}

export interface AccessMapActionDto {
	action: string
	description: string
	/** `relation` when no grant gives it, an administrator's included (ADR-0103). Absent otherwise, and from an older Control. */
	held?: 'relation'
	/** `explicit` when an agent holds it only where a person allowed it by name (ADR-0109). Absent otherwise. */
	consent?: 'explicit'
	/** The endpoints whose requirement names it and that a person or a script calls, by path. */
	endpoints: AccessMapEndpointDto[]
	/** What it does to people: `manage the members of each org`, `list the application's members`. */
	members: string[]
	/** The share links it issues: `issue share links of shared to a note, which grant notes.read`. */
	links: string[]
	/**
	 * The tables it reaches, by name: what it does there, where their rows lie (in org, app-wide), and `also` the other
	 * paths it reaches them through or that their rows open (a path column, a reveal, an access view, a condition).
	 */
	tables: { table: string; lies: string; operations: string[]; also: string[] }[]
	/** The stored files it reads, uploads or deletes: `read, upload the files of attachments (rows of notes)`. */
	files: string[]
}

/** One endpoint, job or migration of a published snapshot and its steps off the paved road. */
export interface DeviationSubjectDto {
	/** `Endpoint \`id\``, `Job \`name\`` or `Migration \`file\``. */
	subject: string
	/** Each step, phrased to follow the subject: `declares raw SQL (\`read\`)`. */
	steps: string[]
}

/** Who reaches an endpoint, most exposed first. */
export const SURFACE_REACHES = ['anyone', 'link', 'app', 'machine', 'human'] as const

/** An endpoint is listed under its most exposed caller: `anyone` for an anonymous kind, `app` for an `app:<id>` caller. */
export type SurfaceReach = (typeof SURFACE_REACHES)[number]

/** One endpoint of a published snapshot, in the approval's words. */
export interface SurfaceEndpointDto {
	id: string
	method: EndpointMethod
	path: string
	kind: EndpointKind
	reach: SurfaceReach
	/** Every caller kind the endpoint admits; empty for an anonymous kind. */
	callers: string[]
	/** What a caller must hold: `who are members` or `` with `notes.read` (on `note`) ``; null for an anonymous kind. */
	requirement: string | null
	/** What else opens the endpoint: another origin, a file it answers, a body limit, a form's protection, a signature. */
	notes: string[]
	/**
	 * The same notes, in the same order, each with what it is about. Beside `notes`, never instead of it: a builder
	 * daemon of an older release reads `notes` as text and drops a field it does not know. Absent from a Control
	 * released before it.
	 */
	noteFacts?: SurfaceNoteDto[]
}

/**
 * What a surface note is about: an opaque root it takes, another origin it is callable from, a file it answers or
 * takes, an upload's body limit, a form's protection, a procedure's buckets and challenge (`guards`), how long it waits
 * for a body of what size and how long it runs (`limits`), a webhook's signature, the tool an agent calls it as. A line that already says one
 * (`AccessChangeDto.states`) lets the approval page leave that note out of the line's row.
 */
export const SURFACE_NOTE_TOPICS = [
	'opaque-root',
	'cross-origin',
	'answers-file',
	'takes-files',
	'body-limit',
	'form',
	'guards',
	'limits',
	'signature',
	'tool',
] as const

export type SurfaceNoteTopic = (typeof SURFACE_NOTE_TOPICS)[number]

/** One thing that opens an endpoint or stands in front of it, in the approval's words. */
export interface SurfaceNoteDto {
	topic: SurfaceNoteTopic
	text: string
	/**
	 * The procedure's `limits` are the framework's defaults (its body limit and time limit, without file fields): the
	 * approval page says them once for every such row instead of on each.
	 */
	default?: true
}

export interface PutAppEnvRequest {
	domain?: string | null
	publicOrigin?: string | null
	/** Replaces the stored list; omitted keeps it, and an empty list clears it. */
	crossOrigins?: string[]
	triggerRef?: string | null
	/** Omitted keeps the stored value. Only a Zerops environment of an app with a GitHub connection qualifies. */
	authoring?: boolean
	/** Set when the environment is created, `standard` when omitted; it never changes afterwards. */
	kind?: AppEnvKind
	namespaceId?: string | null
	target: ProviderEnvelopeDto
	artifact: ProviderEnvelopeDto
}

export type DeploymentNamespaceState = 'pending' | 'provisioning' | 'ready' | 'failed'

export interface DeploymentNamespaceDto {
	id: string
	env: string
	provider: string
	exclusiveAppId: string | null
	target: ProviderEnvelopeDto
	state: DeploymentNamespaceState
	/**
	 * The last lifecycle failure, redacted and bounded, with its class in `lastErrorCode`: a stable
	 * identifier — a provider error code such as `insufficientPermissions`, or `internal` when the cause
	 * was not a typed provider failure — so a console can tell two failures apart without matching prose.
	 * A row written before the codes existed carries a message and no code.
	 */
	lastError: string | null
	lastErrorCode: string | null
	/**
	 * Present only while a `namespaces.update` is unconfirmed (`lastErrorCode` `namespaceUpdateUnconfirmed`):
	 * the target that update was moving to. Retrying `namespaces.update` with it finishes the update.
	 */
	unconfirmedTarget?: ProviderEnvelopeDto
	/** Whether the namespace's proxy can serve MCP tools (ADR-0109); in the list alone, and absent from an older Control. */
	servesTools?: boolean
	createdAt: number
}

export interface DeploymentNamespaceDetailDto extends DeploymentNamespaceDto {
	presentation: DeploymentNamespacePresentationDto | null
	/**
	 * The public hosts this namespace serves, with the environment that already claimed each one. Absent
	 * where the provider names none — a placement whose domains are bound out of band, or one whose entry
	 * point is not published yet.
	 */
	readonly hosts?: readonly DeploymentNamespaceHostDto[]
	/** The resource names each application environment reserves here, by environment. Absent from an older Control. */
	readonly claims?: readonly DeploymentNamespaceClaimsDto[]
}

/**
 * The resource names one application environment reserves in a namespace. `namespaces.releaseClaims` frees them once the
 * provider confirms each resource gone; deleting the environment does the same on its own.
 */
export interface DeploymentNamespaceClaimsDto {
	readonly appId: string
	readonly env: string
	readonly resourceKeys: readonly string[]
}

/** One host a namespace serves, and the application environment whose domain already takes it. */
export interface DeploymentNamespaceHostDto {
	readonly host: string
	readonly port: number
	readonly takenBy?: {
		readonly appId: string
		readonly environment: string
	}
}

export interface CreateDeploymentNamespaceRequest {
	id: string
	env: string
	exclusiveAppId?: string | null
	target: ProviderEnvelopeDto
}

export interface AdoptDeploymentNamespaceRequest {
	env: string
	exclusiveAppId?: string | null
	target: ProviderEnvelopeDto
}

/**
 * A namespace's new provider target. Its payload may name only what changes; the provider merges it over
 * the stored one. Only what the provider can change in place is accepted — on Zerops the PostgreSQL
 * profile. A field the target does not have is a 400; any other change is a 409 that names the supported
 * path, a new namespace under a new id.
 */
export interface UpdateDeploymentNamespaceRequest {
	target: ProviderEnvelopeDto
}

export interface DeploymentNamespaceFactDto {
	readonly label: string
	readonly value: string
	/** Set when the value names a LIVE provider resource that outlives the namespace row (see removal). */
	readonly resource?: boolean
}

export interface DeploymentNamespacePresentationDto {
	readonly preset: string
	readonly title: string
	readonly facts: readonly DeploymentNamespaceFactDto[]
	readonly instructions: readonly string[]
}

export interface DeploymentNamespacePresetDto {
	readonly id: string
	readonly label: string
	readonly description: string
	readonly requiresExclusiveApp: boolean
}

export interface DeploymentNamespacePublicAccessChoiceDto {
	readonly id: string
	readonly label: string
	readonly description: string
}

/** The ways of public access a new namespace may have; the chosen id goes to `namespaces.plan` as `options.publicAccess`. */
export interface DeploymentNamespacePublicAccessDto {
	readonly choices: readonly DeploymentNamespacePublicAccessChoiceDto[]
	/** The choice the installation itself is reached by; null when the provider could not tell. */
	readonly installation: string | null
}

export interface DeploymentNamespaceOperatorDto {
	readonly presets: readonly DeploymentNamespacePresetDto[]
	/** Absent when the provider offers no choice. */
	readonly publicAccess?: DeploymentNamespacePublicAccessDto
}

export interface DeploymentNamespaceListResponse {
	items: DeploymentNamespaceDto[]
	operator: DeploymentNamespaceOperatorDto | null
}

/**
 * What removal leaves behind. Fabrika deletes no provider resource: it holds OWNER on the projects it
 * creates ([ADR-0034](../../../docs/decisions/0034-the-control-plane-creates-the-projects-it-owns.md)),
 * so deleting one is a destructive act on live state that stays with the operator. The removed row is
 * returned whole — its provider target and presentation name what is now unowned.
 */
export interface RemoveDeploymentNamespaceResponse {
	readonly removed: DeploymentNamespaceDetailDto
}

/** The namespaces whose proxy rebuild `namespaces.republishAll` submitted. */
export interface RepublishAllNamespacesResponse {
	readonly namespaceIds: readonly string[]
}

/**
 * What a data store's provider backups say now: `ok` and `overdue` judge the newest backup against the
 * schedule; `none` is a store with no backup that should have one (or whose schedule the provider does not judge);
 * `pending` a scheduled one whose first run has not come; `unscheduled` one with backups whose schedule the provider
 * does not judge; `notBackedUp` a store the provider
 * never backs up (object storage); `unreadable` a read that failed.
 */
export type ProviderBackupStatus = 'ok' | 'overdue' | 'none' | 'pending' | 'unscheduled' | 'notBackedUp' | 'unreadable'

/** One database or bucket of the installation or of a namespace, and its provider's own backups of it. */
export interface ProviderBackupStoreDto {
	/** Null for the installation's own stores. */
	readonly namespaceId: string | null
	readonly name: string
	readonly kind: 'database' | 'objectStorage'
	readonly status: ProviderBackupStatus
	/** Why the read failed, for `unreadable`; never a credential. */
	readonly reason: string | null
	readonly schedule: string | null
	readonly retention: string | null
	/** The newest backup should be at least this new (ISO 8601); null when the schedule is not judged. */
	readonly expectedSince: string | null
	readonly count: number
	readonly newestAt: string | null
	readonly newestBytes: number | null
	/** The oldest restore point (ISO 8601). */
	readonly oldestAt: string | null
}

/** `providerBackups`: null `stores` when the installation's provider reports no backups of its own. */
export interface ProviderBackupsResponse {
	readonly provider: string
	readonly readAt: string
	readonly stores: readonly ProviderBackupStoreDto[] | null
}

/** `dataJurisdiction.read`: null `report` when the installation's provider cannot tell where its data lies (ADR-0113). */
export interface DataJurisdictionResponse {
	readonly provider: string
	readonly readAt: string
	readonly report: ProviderDataJurisdictionReport | null
}

/** `dataJurisdiction.setting`: null `setting` when the provider keeps none. */
export interface DataJurisdictionSettingResponse {
	readonly setting: ProviderJurisdictionSetting | null
}

/** One exception from the data jurisdiction that a deploy of the application's `env` may rely on. */
export interface ApplicationJurisdictionException extends ProviderJurisdictionException {
	readonly env: string
}

/**
 * `data.dump`: a one-time link to one database backup the provider stored, or, for an input naming `backup`, links to
 * one of the environment's consistent backups in its files bucket (ADR-0070 §5): `url` its data, `manifestUrl` its manifest.
 */
export interface DataDumpDto {
	/** Works once and dies within minutes. A credential: download it at once; never print, log or store it. */
	readonly url: string
	/**
	 * The consistent backup's manifest, a credential as `url` is; absent for a provider's backup and from a Control before
	 * the field.
	 */
	readonly manifestUrl?: string
	/** The SHA-256 of the manifest's text as Control read and checked it, beside `manifestUrl`; a reader holds its copy to it. */
	readonly manifestSha256?: string
	/** The provider's name of the database. */
	readonly store: string
	/** The namespace of an application environment's database; null for one of the installation's own. */
	readonly namespaceId: string | null
	/** The database is the namespace's, shared by its other applications, and the backup holds all of them. */
	readonly shared: boolean
	/** The provider's name of the backup. */
	readonly backup: string
	/** When the backup was taken (ISO 8601), or null when the provider does not say. */
	readonly takenAt: string | null
	readonly bytes: number | null
	/** The backup was taken by this call. */
	readonly fresh: boolean
	/** The file's form, and how to restore it. */
	readonly format: string
}

/** The resource keys released; each was confirmed gone at the provider in the same call. */
export interface ReleaseNamespaceClaimsResponse {
	readonly released: readonly string[]
	/** Present when the release committed but Control could not record its audit entry; it names a log reference. */
	readonly warning?: string
}

export interface PlanDeploymentNamespaceRequest {
	id: string
	env: string
	preset: string
	exclusiveAppId?: string
	options?: JsonValue
}

export interface PlannedDeploymentNamespaceDto {
	readonly id: string
	readonly env: string
	readonly exclusiveAppId?: string
	readonly target: ProviderEnvelopeDto
}

export interface PlanDeploymentNamespaceResponse {
	readonly namespace: PlannedDeploymentNamespaceDto
	readonly presentation: DeploymentNamespacePresentationDto
}

/**
 * Where an app secret's value is kept: `vault` (control's vault), `provider` (the provider's own storage),
 * or `legacy` — a row from before secrets were vault-only, which no deploy resolves until it is set again.
 */
export type AppSecretStorage = 'vault' | 'provider' | 'legacy'

export interface AppSecretDto {
	appId: string
	env: string | null
	name: string
	storage: AppSecretStorage
	/** The `vault:` ref; null for any other storage, whose stored ref control cannot vouch for. */
	valueRef: string | null
	createdAt: number
}

/** The plaintext is write-only: control seals it and stores only the resulting ref. */
export interface PutAppSecretRequest {
	name: string
	value: string
	env?: string | null
}

export interface AppVarDto {
	appId: string
	env: string | null
	name: string
	value: string
	createdAt: number
}

export interface PutAppVarRequest {
	name: string
	value: string
	env?: string | null
	/**
	 * The caller checked the value is not a credential. Without it Control refuses a variable whose name or value looks
	 * like one, because a variable is shown in clear to everyone who manages the application; a credential is a secret.
	 */
	notSecret?: boolean
}

export interface RegisterAppRequest extends AppOptionalFields {
	id: string
	repoUrl: string
	env: string
	domain?: string | null
	publicOrigin?: string | null
	/** The environment's cross-origin list (ADR-0022); omitted lists none. */
	crossOrigins?: string[]
	triggerRef?: string | null
	namespaceId?: string | null
	target: ProviderEnvelopeDto
	artifact: ProviderEnvelopeDto
}

export interface RegisterAppResponse {
	app: AppDto
	env: AppEnvDto
}

export type RunTrigger = 'webhook' | 'manual' | 'poll'
/** `awaiting_approval`: the run widens access on a protected environment and waits for a human (ADR-0050). */
export type RunStatus = 'pending' | 'running' | 'awaiting_approval' | 'succeeded' | 'failed'

export interface RunDto {
	id: string
	appId: string
	env: string
	ref: string
	commitSha: string | null
	trigger: RunTrigger
	/** Who created the run: `user:<id>`, `service:<id>`, `oauth:<id>` (an MCP client acting for a user), `webhook:<connection>` or `poll`. */
	actor: string | null
	status: RunStatus
	exitCode: number | null
	externalRunId: string | null
	logKey: string | null
	createdAt: number
	startedAt: number | null
	finishedAt: number | null
	/** When someone asked to cancel the run; a run that finished with it set was cancelled, unless it succeeded first. */
	cancelRequestedAt: number | null
	/**
	 * Where a person decides the run, `<console>/approvals/<run id>`: while it waits for approval, and from its creation for
	 * a non-person's run of a protected environment, which parks there once classified (ADR-0050 §4). Absent otherwise, and
	 * where Control knows no console origin.
	 */
	approvalUrl?: string
	/** When a parked run expires unless a person decided it (ADR-0050 §4); absent when it waits for no decision. */
	approvalDeadline?: number
	/**
	 * Why a run failed without deploying: a person refused it, nobody decided it before its deadline, or it stopped before
	 * its first migration or deploy (`untouched`).
	 */
	failureCause?: RunFailureCause
	/** The newer run of the environment whose approval or success failed this one before it deployed (ADR-0050 §6); absent otherwise. */
	supersededBy?: string
}

export type RunFailureCause = 'rejected' | 'expired' | 'untouched'

/** What a change line is about (ADR-0050 §3). */
export const CHANGE_SUBJECT_KINDS = [
	'application',
	'endpoint',
	'mount',
	'dimension',
	'action',
	'role',
	'table',
	'file-collection',
	'file-kind',
	'job',
	'export',
	'import',
	'token',
	'csp',
	'migration',
	'service',
] as const

export type ChangeSubjectKind = (typeof CHANGE_SUBJECT_KINDS)[number]

export interface ChangeSubjectDto {
	kind: ChangeSubjectKind
	/**
	 * The endpoint id, the table, the role, the migration file, the CSP directive, the private service; the application's
	 * id for `application`.
	 */
	name: string
	/** An endpoint's route: the candidate's row, or the baseline's for a removed endpoint. */
	method?: EndpointMethod
	path?: string
}

/** Who reaches an endpoint: the candidate's row, or the baseline's for a removed endpoint, in the surface's terms. */
export interface ChangeAudienceDto {
	reach: SurfaceReach
	/** The link mount whose share links reach it, for a `link` reach. */
	mount?: string
	/** What a caller must hold, as `SurfaceEndpointDto.requirement` words it; null for an anonymous kind. */
	requirement: string | null
	/**
	 * Every caller kind the endpoint admits, sorted, as `SurfaceEndpointDto.callers`; empty for an anonymous kind. Absent
	 * on a line classified before lines carried it.
	 */
	callers?: string[]
}

/** What a call sets off, when the line says so. */
export interface ChangeConsequenceDto {
	kind: 'starts-job'
	job: string
}

/**
 * One plain-language line of an access change. `effect` is `widens` when it can grant access the baseline did not,
 * `narrows` when it can only take access away, and `neutral` when it admits no one new and takes nothing away.
 * `review: 'closer'` marks a line the approver reads the code behind (a step off the paved road, a call anyone sets off,
 * …), and `reason` says which. A line classified before lines carried facts has no `rule`, `subject` or `reason`.
 */
export interface AccessChangeDto {
	effect: 'widens' | 'narrows' | 'neutral'
	line: string
	review?: 'closer'
	reason?: ReviewReason
	/** The line opens an endpoint to the pages on the origins the environment lists; `ApprovalDto.crossOrigins` names them. */
	environmentOrigins?: true
	/** The comparison that produced the line, a stable code (`endpoint.body-limit`); it never holds an application's name. */
	rule?: string
	subject?: ChangeSubjectDto
	/** Who reaches the endpoint, on an endpoint subject. */
	audience?: ChangeAudienceDto
	consequence?: ChangeConsequenceDto
	/**
	 * The line's words in a row that already names its endpoint, route and audience (the approval page's caller groups):
	 * `New endpoint`, `Output \`header\` gains field \`reference\``. Absent where the line has no shorter form.
	 */
	inRow?: string
	/** The surface notes of its endpoint the line already says, so its row does not say them again. */
	states?: SurfaceNoteTopic[]
	/** The statement an `application.sql-statement` line is about; absent on a line classified before lines carried it. */
	statement?: ChangeStatementDto
}

/**
 * A server module's SQL statement a line is about, matched by file and text, never by line: its file, the SHA-256 of its
 * text (the candidate's for a new or changed statement, the baseline's for a removed one), and which way it changes. A
 * changed statement also names the baseline statement it replaces, whose removal the line stands for. A plan binds the
 * line by all of it (ADR-0050 §5).
 */
export interface ChangeStatementDto {
	file: string
	digest: string
	change: 'added' | 'removed'
	/** The digest of the baseline statement a changed one replaces; absent on a new or removed one. */
	replaces?: string
}

/**
 * The access check Control posted on one pull request head for one environment: the page its GitHub check run links to.
 * Information about a head, never a decision: the deploy of the merge is still classified and approved on its own.
 */
export interface PullRequestAccessDto {
	appId: string
	env: string
	headSha: string
	pullNumber: number
	/** When the check was computed, unix seconds. */
	checkedAt: number
	/** The digest of the environment's published snapshot the head was compared with. */
	baselineDigest: string
	/** The result the check posted; null for a check posted before Control kept its result. */
	result: PullRequestAccessResultDto | null
}

export type PullRequestAccessResultDto =
	| {
		kind: 'classified'
		outcome: 'none' | 'no-widening' | 'widening'
		changes: AccessChangeDto[]
		candidateDigest: string
		/** The published run the head was compared with; null for an environment that has published nothing. */
		baselineRunId: string | null
		protected: boolean
		/** On a protected environment, a deploy of this change would wait for a person. */
		waits: boolean
		/** The merge deploys to the environment; otherwise it is compared with what the environment runs now. */
		deployedByMerge: boolean
	}
	/** The deploy would refuse the commit: a fixed line of codes and file names. */
	| { kind: 'refused'; reason: string }

/** A run's access change against its environment's active snapshot (ADR-0050 §3). */
export interface ApprovalDto {
	run: RunDto
	/**
	 * `none`: no line. `no-widening`: lines that narrow or leave access unchanged. `widening`: a line widens. On a
	 * protected environment only a change with a line of a chosen category waits (`waitsForApproval`); any other publishes at once.
	 */
	outcome: 'none' | 'no-widening' | 'widening'
	changes: AccessChangeDto[]
	/** The digest of the run's snapshot and of the active one it was compared with: an approval is bound to both. */
	candidateDigest: string
	baselineDigest: string
	/** The published run the change was compared with; null when nothing was published. */
	baselineRunId: string | null
	protected: boolean
	/** The categories the run was classified under (ADR-0083); the defaults for a run classified before they existed. */
	categories: ApprovalCategory[]
	/**
	 * The environment's cross-origin list as it stands now: the pages an endpoint the contract opens to the environment's
	 * list answers. It is set on the environment, takes effect at once, and no approval covers it (ADR-0050). Only on one
	 * approval read while the run waits for a decision, its environment exists and a line has `environmentOrigins`;
	 * empty when the environment lists none.
	 */
	crossOrigins?: string[]
	/**
	 * The candidate's endpoints the change names, as the environment page's surface words them: who reaches each, what it
	 * requires, and what else opens it or stands in front of it (another origin, a body limit, rate buckets, a challenge).
	 * A removed endpoint is not among them. Empty for a run that stored no snapshot, and on the approvals list.
	 */
	endpoints: SurfaceEndpointDto[]
	/**
	 * The candidate's roles and what each action of theirs reaches: the access the run would publish to people and
	 * scripts, by role (workloads and other applications are the change's). Absent on the approvals list, for a run that
	 * stored no snapshot, and from a Control released before it.
	 */
	accessMap?: AccessMapDto
	/**
	 * The human who approved it, once one did. `holds` is false once the approval lapsed: an older run of the environment
	 * published another change first, the change still widens against it, and the run waits for a new approval (ADR-0050
	 * §2). A refusal or a cancellation of such a run drops the approval, so a decided run's approval always held.
	 */
	approval: { principalId: string; label: string; approvedAt: number; holds: boolean } | null
	/**
	 * Two different people decide the run (`approvers: 2`): the first one's approval, on these digests, while the run waits
	 * for the second. Absent otherwise.
	 */
	partialApproval?: { principalId: string; label: string; approvedAt: number }
	/** How many people decide the run: the most any of its waiting categories asks for (ADR-0083 §8). */
	approvers: 1 | 2
	/**
	 * Whether the person behind `request` may approve it: false when a waiting category sets `requesterMayApprove: false`
	 * (ADR-0083 §8), and then `requesterPersonId` of the request names who may not, or, when null, that nobody may.
	 */
	requesterMayApprove: boolean
	/** What deciding the run takes beyond the session: a passkey when a waiting category says `webauthn` (ADR-0050 §5). */
	stepUp: StepUpMode
	/** When the parked run expires unless decided; absent once decided, and for a run parked before deadlines existed until maintenance sets one. */
	deadline?: number
	/** A non-person asked for the deploy (ADR-0050 §4): who, and the commit. Absent for any other run. */
	request?: DeployRequestDto
	/**
	 * The newer run of the environment that stopped this one before it deployed: by its success, or by its approval while
	 * this one waited for its own (ADR-0050 §6). Only on one approval read.
	 */
	supersededBy?: string
	/**
	 * The lines the environment's approved plans cover now. Only on one approval read of a waiting run of a protected
	 * environment that still publishes the snapshot the run was compared with, when a plan covers a line; absent from a
	 * Control released before plans.
	 */
	planCoverage?: ApprovalPlanCoverageDto
}

/** Who asked to deploy a protected environment, and what (ADR-0050 §4). Text the agent wrote is marked so by its field. */
export interface DeployRequestDto {
	/** The person the credential acts for, or the service principal that holds it. */
	principal: { id: string; type: string; label: string }
	/** `oauth`: an OAuth client acting for the person (`clientId`); `key`: an API key or another bearer. */
	credential: 'oauth' | 'key'
	/** The OAuth client's id (its metadata URL); the client wrote it, so it is the agent's text. */
	clientId?: string
	/** The commit asked for: always a 40-character SHA. */
	commitSha: string
	/** The commit's message as the source answered it, cut to 4096 characters: the agent's text. Null when it was not read. */
	commitMessage: string | null
	/** The commit the environment runs now, from its last succeeded run; null when none ran. */
	runningCommitSha: string | null
	/** A compare of the running commit with the requested one, on the source's own site; null when there is nothing to compare. */
	compareUrl: string | null
}

/** Approve or refuse one parked run. The digests are the ones the approver read; a reclassified run refuses them. */
export interface CompleteApprovalRequest {
	runId: string
	decision: 'approve' | 'reject'
	candidateDigest: string
	baselineDigest: string
	/** The assertion bound to this decision, when deciding the run takes a step-up (`ApprovalDto.stepUp`). */
	stepUp?: ApprovalStepUp
}

/** Change whether, and with which mode per category, a change waits for approval on one environment (ADR-0050 §4, ADR-0083). */
export interface SetEnvironmentProtectionRequest {
	appId: string
	env: string
	protected: boolean
	/** The mode of each category while protected; omitted keeps the stored choice. A mode the category does not take is a 400. */
	policy?: ApprovalPolicy
	/** The settings beside the modes; omitted keeps the stored ones. A value out of its bounds is a 400. */
	settings?: ApprovalSettings
	/** A passkey assertion bound to this change, which a change that `weakensStepUp` takes (ADR-0050 §5). */
	stepUp?: ApprovalStepUp
}

export interface TriggerDeployRequest {
	appId: string
	env: string
	ref?: string
}

export interface RunTailResponse {
	lines: RunLogLine[]
	cursor: number
	done: boolean
	status: RunStatus
}

export interface RunLogResponse {
	lines: RunLogLine[]
	status?: RunStatus
}

export { OPS_ROW_COUNT_CAP, type OpsContentView, type OpsView } from '@fabrika/auth-core'
export * from './approval-plans.js'
export * from './approval-policy.js'
export * from './approval-requests.js'
export * from './approval-step-up.js'
export * from './approval-view.js'
export * from './requested-keys.js'
export type {
	AdoptNamespaceInput,
	AppEnvironmentInput,
	AppIdInput,
	AppNamedValueInput,
	ControlRpcContract,
	CreateAppRequest,
	DeleteAppEnvResponse,
	DeleteAppResponse,
	DescribeConnectorRequest,
	GitHubSourceConnectionInput,
	GitHubSourceConnectionRpcContract,
	NamespaceIdInput,
	OkResponse,
	ProviderRemovalLines,
	PullRequestAccessInput,
	PutAppEnvironmentInput,
	PutAppSecretInput,
	PutAppVarInput,
	ReleaseNamespaceClaimsInput,
	RotateTokenKeyResponse,
	RunIdInput,
	RunListInput,
	SecretValueInput,
	SecretValueResponse,
	TailRunInput,
	UpdateNamespaceInput,
} from './rpc.js'
export type {
	DataBackupDto,
	DataBackupScheduleDto,
	DataBackupState,
	DataBackupTableRows,
	DataDumpInput,
	DataEnvironmentDto,
	DataImportUploadDto,
	DataOperationDto,
	DataOperationKind,
	DataOperationListInput,
	DataOperationResolution,
	DataOperationState,
	DataOperationStep,
	DataRecoveryDto,
	DataRehearsalOutcome,
	MaintenanceMode,
	RecoverDataOperationInput,
	SetDataBackupScheduleInput,
	StartDataOperationInput,
} from './rpc.js'
export {
	DATA_OPERATION_MAX_PAGE_SIZE,
	DATA_OPERATION_RESOLUTIONS,
	dataDumpInputSchema,
	dataOperationListInputSchema,
	IMPORT_DIGEST_PATTERN,
	IMPORT_DUMP_PATTERN,
	IMPORT_FILES_KEYS_MAX_BYTES,
	IMPORT_FILES_MAX_KEYS,
	recoverDataOperationInputSchema,
	startDataOperationInputSchema,
} from './rpc.js'
