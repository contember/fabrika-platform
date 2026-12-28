import { contractArtifactSchema } from '@fabrika/app/contract'
import {
	type ContractArtifact,
	FILE_RETENTION_MIN_DAYS,
	isDigest,
	isManagedCredential,
	parseApplicationObjects,
	parseFileRetentionDays,
	PROVISIONING_SECRET_NAME,
	releaseFrom,
} from '@fabrika/auth-core'
import { FRAMEWORK_RELEASE_PATTERN } from '@fabrika/provider-contract'
import { z } from 'zod'
import { DATA_JURISDICTIONS, type DataJurisdiction, type DataJurisdictionInForce, dataJurisdictionInForceSchema } from './data-jurisdiction'
import { isNamePrefix } from './platform-names'
import { PLATFORM_RELEASE } from './platform-release'
import { holdsProvisioningCredential, mayBeProvisioningUrl } from './provisioning-credential'

/** How the runner, and the check step after the tests, install a checkout: the dependencies its `bun.lock` pins. */
export const CHECKOUT_INSTALL_ARGS: readonly string[] = ['install', '--frozen-lockfile']

export const runnerStateSchema = z.enum(['pending', 'cloning', 'installing', 'deploying', 'succeeded', 'failed'])

/** The lifecycle a run moves through inside the transport container. */
export type RunnerState = z.infer<typeof runnerStateSchema>

/** The IAM schema the executor compiled from the checkout, as JSON text; the control plane parses, validates and applies it with its own key. */
export const runnerIamReconcileSchema = z.object({ app: z.string(), schemaJson: z.string() })

export type RunnerIamReconcile = z.infer<typeof runnerIamReconcileSchema>

/** What the executor leaves at `$FABRIKA_RUNNER_OUTCOME_FILE` for the runner to fold into its terminal status. */
export interface RunnerOutcomeFile {
	readonly iamReconcile?: RunnerIamReconcile
	/** A failed deploy that stopped before its first migration or Worker deploy (`ProviderTerminalOutcome.untouched`). */
	readonly untouched?: boolean
}

export const RUNNER_OUTCOME_FILE_ENV = 'FABRIKA_RUNNER_OUTCOME_FILE'

/** The executor's copy of `CloudflareRunnerJob.installationApps`: a JSON array of `<app>@<env>`. */
export const INSTALLATION_APPS_ENV = 'FABRIKA_INSTALLATION_APPS'

/** The executor's copy of `CloudflareRunnerJob.stateNamespaces`: a JSON array of `{ deployment, namespace }`. */
export const STATE_NAMESPACES_ENV = 'FABRIKA_INSTALLATION_STATE_NAMESPACES'

/** The executor's copy of `CloudflareRunnerJob.crossOrigins`: a JSON array of the environment's exact origins. */
export const CROSS_ORIGINS_ENV = 'FABRIKA_CROSS_ORIGINS'
/** The executor's copy of `CloudflareRunnerJob.mcp`: the clients the environment serves its MCP tools to. */
export const MCP_CLIENTS_ENV = 'FABRIKA_MCP_CLIENTS'

/** The executor's copy of `CloudflareRunnerJob.operationsOrigin`: the origin of the environment's Operations ingest. */
export const OPERATIONS_ORIGIN_ENV = 'FABRIKA_OPERATIONS_ORIGIN'

/** The executor's copy of `CloudflareRunnerJob.iamService`: IAM's Worker by its remote name, which every application binds. */
export const IAM_SERVICE_ENV = 'FABRIKA_IAM_SERVICE'

/**
 * The installation's Workers trace head sampling rate: a variable of its GitHub Environment, Control's Worker var, and
 * the executor's copy of `CloudflareRunnerJob.traceSampling`. Unset writes no `traces`, which Cloudflare reads as off.
 */
export const TRACE_SAMPLING_ENV = 'FABRIKA_CLOUDFLARE_TRACE_SAMPLING'

/** The text of a rate: a decimal with at most six places, so a number's `String` (the runner's copy) never has an exponent. */
const TRACE_SAMPLING_TEXT = /^\d+(\.\d{1,6})?$/

/** A head sampling rate as Cloudflare accepts one, from 0 to 1, whose `String` reads back as itself. */
export const isTraceSampling = (rate: number): boolean => Number.isFinite(rate) && rate >= 0 && rate <= 1 && TRACE_SAMPLING_TEXT.test(String(rate))

/** Decode the trace sampling rate. Undefined when unset or empty; anything else `isTraceSampling` refuses fails. */
export const parseTraceSampling = (raw: string | undefined): number | undefined => {
	const value = raw?.trim() ?? ''
	if (value === '') return undefined
	const rate = TRACE_SAMPLING_TEXT.test(value) ? Number(value) : Number.NaN
	if (!isTraceSampling(rate)) throw new Error(`${TRACE_SAMPLING_ENV} must be a decimal from 0 to 1 with at most six places, for example 0.1`)
	return rate
}

/** A Worker's `observability.traces` at `rate`; 0 turns traces off. */
export const workerTraces = (rate: number): { readonly enabled: boolean; readonly head_sampling_rate: number } => ({
	enabled: rate > 0,
	head_sampling_rate: rate,
})

/**
 * The installation's R2 location hint: a variable of its GitHub Environment, Control's Worker var, and the executor's
 * copy of `CloudflareRunnerJob.locationHint`. A bucket a deploy creates is placed near it; an existing one stays where
 * it is. Unset creates without a hint.
 */
export const LOCATION_HINT_ENV = 'FABRIKA_CLOUDFLARE_LOCATION_HINT'

/** The location hints R2 accepts when it creates a bucket. */
export const LOCATION_HINTS = ['wnam', 'enam', 'weur', 'eeur', 'apac', 'oc'] as const

export type LocationHint = (typeof LOCATION_HINTS)[number]

export const isLocationHint = (value: string): value is LocationHint => LOCATION_HINTS.some((hint) => hint === value)

/** Decode the location hint, in either case. Undefined when unset or empty; anything but one of `LOCATION_HINTS` fails. */
export const parseLocationHint = (raw: string | undefined): LocationHint | undefined => {
	const value = raw?.trim().toLowerCase() ?? ''
	if (value === '') return undefined
	if (!isLocationHint(value)) throw new Error(`${LOCATION_HINT_ENV} must be one of ${LOCATION_HINTS.join(', ')}`)
	return value
}

/**
 * How many days a removed file's object outlives its row: a variable of the installation's GitHub Environment, Control's
 * Worker var, and the executor's copy of `CloudflareRunnerJob.fileRetentionDays`. A deploy writes it on the application
 * as `FABRIKA_FILE_RETENTION_DAYS`.
 */
export const FILE_RETENTION_ENV = 'FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS'

/** The longest retention an installation may set; the application's reader has no upper bound, so this may widen. */
export const FILE_RETENTION_MAX_DAYS = 365

/** Decode the file retention in days: `FILE_RETENTION_DEFAULT_DAYS` when unset or empty; out of bounds or no integer fails. */
export const parseFileRetention = (raw: string | undefined): number => {
	const days = parseFileRetentionDays(raw)
	if (days === null || days > FILE_RETENTION_MAX_DAYS) {
		throw new Error(
			`${FILE_RETENTION_ENV} must be a whole number of days from ${FILE_RETENTION_MIN_DAYS} to ${FILE_RETENTION_MAX_DAYS}: an in-place rewind reaches ${FILE_RETENTION_MIN_DAYS} days back and must still find the files its rows reference`,
		)
	}
	return days
}

export const isFileRetentionDays = (days: number): boolean =>
	Number.isInteger(days) && days >= FILE_RETENTION_MIN_DAYS && days <= FILE_RETENTION_MAX_DAYS

/** A Worker's remote name as Cloudflare accepts one: lowercase letters, digits and dashes, at most 63, no leading dash. */
export const isWorkerName = (value: string): boolean => /^[a-z0-9][a-z0-9-]{0,62}$/.test(value)

/** The executor's copy of `CloudflareRunnerJob.applicationObjects`: JSON `{ object, objects }`, the pointer Control records. */
export const APPLICATION_OBJECTS_ENV = 'FABRIKA_RUNNER_APPLICATION_OBJECTS'

/** The executor's copy of `CloudflareRunnerJob.verifiesDump`: `true`, or unset. */
export const VERIFIES_DUMP_ENV = 'FABRIKA_RUNNER_VERIFIES_DUMP'

/** The executor's copy of `CloudflareRunnerJob.filesLocation`: the location hint a relocation moved the files bucket to. */
export const FILES_LOCATION_ENV = 'FABRIKA_RUNNER_FILES_LOCATION'

/**
 * The serving object and the listed objects as the job and the executor carry them: the shape `parseApplicationObjects`
 * accepts, so a pointer the application would refuse never reaches a deploy.
 */
export const applicationObjectsSchema = z.object({ object: z.string(), objects: z.array(z.string()) }).strict().transform((value, ctx) => {
	const parsed = parseApplicationObjects(value.object, value.objects.join(','))
	if (parsed === null) {
		ctx.addIssue({ code: 'custom', message: 'not a valid serving object and object list' })
		return z.NEVER
	}
	return parsed
})

/**
 * The access Control approved for a run (ADR-0050): the contract it read at the commit, in this release's model, and
 * the digest the application's own framework release computes for it. The proxy table and `FABRIKA_CONTRACT_DIGEST`
 * follow this, never the checkout. The digest is not `contractDigest(contract)` when Control upcast the contract from
 * an older release's artifact (ADR-0062), so the executor cannot recompute it and takes Control's.
 */
export interface RunnerApprovedAccess {
	readonly kind: 'contract'
	readonly contract: ContractArtifact
	readonly contractDigest: string
	/**
	 * The framework release the application pins (`applicationRelease`), which every release gate of the deployer reads:
	 * the Durable Object from 0.9, the stateless Worker before it. An older Control sends its reader's
	 * release here, a newer patch of the same minor. Absent from a Control older than the runner, which deploys the
	 * older shape.
	 */
	readonly framework?: string
	/**
	 * The `@fabrika/check` release Control read the application with (`ProviderApprovedAccess.checker`), which the
	 * deploy's `check` step runs. Absent from a Control older than the runner; that step then fails until Control is upgraded.
	 */
	readonly checker?: string
	/**
	 * Control's own release (`PLATFORM_RELEASE`). A container of an older release refuses the job, and the runner Worker
	 * repeats it (`olderRunnerRefusal`). A runner older than the field refuses it too, since this object is strict.
	 * Absent from a Control older than the field.
	 */
	readonly platformRelease?: string
	/**
	 * Control requires the isolated build (ADR-0086): the build runs in the sandbox, the deploy runs no checkout code. Every
	 * job of a Control that knows it carries it; a runner older than the isolated build does not know the field, and since
	 * this object is strict it refuses the job ("Control runs a newer release than the runner") rather than run the
	 * checkout's code beside the account token. A runner that knows it always builds isolated, with or without it.
	 */
	readonly isolatedBuild?: true
	/**
	 * The installation's resource-name prefix, the same as the job's `namePrefix`. A runner older than the prefix would
	 * drop the job's field and deploy under unprefixed names, which another installation of the account may hold; since
	 * this object is strict, it refuses the job instead.
	 */
	readonly namePrefix?: string
	/**
	 * `postgres` when the approved snapshot keeps the application's data in Postgres through Hyperdrive instead of its
	 * Durable Object's SQLite (`ProviderApprovedAccess.storage`). Absent for SQLite. A runner older than the field refuses
	 * such a job, since this object is strict, rather than deploy a Postgres application onto SQLite.
	 */
	readonly storage?: 'postgres'
	/**
	 * With `postgres`: the application secret that holds the provisioning URL (`ProviderApprovedAccess.provisioningSecret`).
	 * The runner refuses a job with a variable of that name and never hands one to the build; the deploy reads the URL
	 * from the job's secrets alone.
	 */
	readonly provisioningSecret?: string
	/**
	 * The installation's data jurisdiction (ADR-0113), with the exceptions that may name this deployment. Absent without one.
	 * A runner older than the field refuses the job, since this object is strict, rather than create storage outside.
	 */
	readonly dataJurisdiction?: DataJurisdictionInForce
	/** The jurisdiction the environment's objects were created in, as Control records it; absent for none. */
	readonly objectJurisdiction?: DataJurisdiction
	/**
	 * On a move's own deploy: where the Worker it replaces keeps its objects (`ProviderDeployInput.objectsMovedFrom`). A
	 * runner older than the field refuses the job, since this object is strict.
	 */
	readonly objectsMovedFrom?: ObjectsPlace
}

/** A jurisdiction, or `none` for objects in none. */
export type ObjectsPlace = DataJurisdiction | 'none'

const OBJECTS_PLACES = [...DATA_JURISDICTIONS, 'none'] as const

export const isObjectsPlace = (value: string): value is ObjectsPlace => OBJECTS_PLACES.some((place) => place === value)

export const runnerApprovedAccessSchema = z.object({
	kind: z.literal('contract'),
	contract: z.unknown(),
	contractDigest: z.string().refine(isDigest),
	framework: z.string().regex(FRAMEWORK_RELEASE_PATTERN).optional(),
	checker: z.string().regex(FRAMEWORK_RELEASE_PATTERN).optional(),
	platformRelease: z.string().regex(FRAMEWORK_RELEASE_PATTERN).optional(),
	isolatedBuild: z.literal(true).optional(),
	namePrefix: z.string().min(1).refine(isNamePrefix).optional(),
	storage: z.literal('postgres').optional(),
	provisioningSecret: z.string().regex(PROVISIONING_SECRET_NAME).optional(),
	dataJurisdiction: dataJurisdictionInForceSchema.optional(),
	objectJurisdiction: z.enum(DATA_JURISDICTIONS).optional(),
	objectsMovedFrom: z.enum(OBJECTS_PLACES).optional(),
})
	.strict()
	.transform((access, context): RunnerApprovedAccess => {
		const contract = contractArtifactSchema.safeParse(access.contract)
		if (!contract.success) {
			context.addIssue({ code: z.ZodIssueCode.custom, message: 'not a contract artifact' })
			return z.NEVER
		}
		return {
			kind: 'contract',
			contract: contract.data,
			contractDigest: access.contractDigest,
			...(access.framework === undefined ? {} : { framework: access.framework }),
			...(access.checker === undefined ? {} : { checker: access.checker }),
			...(access.platformRelease === undefined ? {} : { platformRelease: access.platformRelease }),
			...(access.isolatedBuild === undefined ? {} : { isolatedBuild: access.isolatedBuild }),
			...(access.namePrefix === undefined ? {} : { namePrefix: access.namePrefix }),
			...(access.storage === undefined ? {} : { storage: access.storage }),
			...(access.provisioningSecret === undefined ? {} : { provisioningSecret: access.provisioningSecret }),
			...(access.dataJurisdiction === undefined ? {} : { dataJurisdiction: access.dataJurisdiction }),
			...(access.objectJurisdiction === undefined ? {} : { objectJurisdiction: access.objectJurisdiction }),
			...(access.objectsMovedFrom === undefined ? {} : { objectsMovedFrom: access.objectsMovedFrom }),
		}
	})

/** What the refusals of `runnerReleaseRefusal` say. A released container answers them: never change either text. */
const UNKNOWN_FIELD = 'the job carries a field this runner does not know'
const OLDER_RUNNER = 'the runner is of an older release than Control'

/**
 * Why a container refuses a well-formed job, or null: an older runner could deploy it without a part it does not know. A
 * newer runner takes it, because an upgrade deploys the runner before Control.
 */
export const olderRunnerRefusal = (job: { readonly approvedAccess?: Pick<RunnerApprovedAccess, 'platformRelease'> }): string | null => {
	const release = job.approvedAccess?.platformRelease
	return release === undefined || releaseFrom(PLATFORM_RELEASE, release)
		? null
		: `${OLDER_RUNNER}: the runner is ${PLATFORM_RELEASE}, Control ${release}`
}

const refusalSchema = z.object({ error: z.string() })

/** The refusal in a container's answer to `/run` when it is of an older release than Control, or null for any other answer. */
export const runnerReleaseRefusal = (body: string): string | null => {
	let answer: unknown
	try {
		answer = JSON.parse(body)
	} catch {
		return null
	}
	const error = refusalSchema.safeParse(answer).data?.error ?? ''
	const at = [UNKNOWN_FIELD, OLDER_RUNNER].map((text) => error.indexOf(text)).find((index) => index !== -1)
	return at === undefined ? null : error.slice(at)
}

/**
 * Why a runner refuses a job, in one line. A job with a field this runner's schema does not know comes from a Control of a
 * newer release, so the line says the two differ; it names no field, because the job is parsed before its key is checked.
 */
export const runnerJobRefusal = (error: z.ZodError): string =>
	error.issues.some((issue) => issue.code === z.ZodIssueCode.unrecognized_keys)
		? `${UNKNOWN_FIELD}: Control runs a newer release than the runner; deploy the runner of Control's release`
		: 'invalid job'

/** Where the runner leaves the job's `RunnerApprovedAccess` as JSON for the executor — beside the checkout, never inside it. */
export const APPROVED_ACCESS_FILE_ENV = 'FABRIKA_APPROVED_ACCESS_FILE'

/**
 * Where the runner leaves the job's secrets, vars and managed environment as one JSON object of names to values, beside
 * the checkout and never inside it. Those names are the application's own, so they never enter the executor's process
 * environment: there a name could steer the runtime that holds the account credential, or replace the credential.
 */
export const DEPLOY_VALUES_FILE_ENV = 'FABRIKA_DEPLOY_VALUES_FILE'

/**
 * What the build sandbox gets of a run's values (ADR-0086): the operator's vars and the public managed values, which the
 * checkout's `pipeline.build` reads by name. Never a secret and never a managed credential: the sandbox runs the checkout's
 * code, and nothing it holds is meant to be secret.
 */
export interface BuildValues {
	readonly vars: Readonly<Record<string, string>>
	readonly managed: Readonly<Record<string, string>>
}

/** A Map first, so a name such as `__proto__` stays a name; `Object.fromEntries` defines it as an own property. */
const publicEntries = (values: Readonly<Record<string, string>> | undefined, keep: (name: string) => boolean): Record<string, string> =>
	Object.fromEntries(new Map(Object.entries(values ?? {}).filter(([name]) => keep(name))))

/**
 * The build values of a job: its vars, and the managed values that are not credentials (`isManagedCredential`, fail
 * closed). A var named like the provisioning secret of a Postgres job is never one of them (the runner refuses such a
 * job before the build; this keeps the sandbox from it whatever the caller checked).
 */
export const buildValuesOf = (
	job: {
		readonly vars?: Readonly<Record<string, string>>
		readonly managedEnvironment?: Readonly<Record<string, string>>
		readonly approvedAccess?: Pick<RunnerApprovedAccess, 'provisioningSecret'>
	},
): BuildValues => ({
	vars: publicEntries(job.vars, (name) => name !== job.approvedAccess?.provisioningSecret),
	managed: publicEntries(job.managedEnvironment, (name) => !isManagedCredential(name)),
})

/**
 * Why a job cannot run for the database it names, or null: a Postgres job names the secret of its provisioning URL, and
 * no variable of the job carries that name, or the URL or its password under another one, since variables reach the build
 * sandbox and the URL is a credential. The first preview of an environment has no approved access and so names no secret:
 * its variables are compared with every secret that may be such a URL. The refusal names the variable, never a value.
 */
export const provisioningSecretRefusal = (
	job: {
		readonly vars?: Readonly<Record<string, string>>
		readonly secrets?: Readonly<Record<string, string>>
		readonly approvedAccess?: Pick<RunnerApprovedAccess, 'storage' | 'provisioningSecret'>
	},
): string | null => {
	const access = job.approvedAccess
	const name = access?.provisioningSecret
	if (access !== undefined && access.storage !== 'postgres') {
		return name === undefined ? null : 'the job names a provisioning secret without a Postgres database'
	}
	if (access !== undefined && name === undefined) {
		return 'the job runs on Postgres and names no provisioning secret: Control runs a newer release than the runner, or an older one'
	}
	if (name !== undefined && Object.hasOwn(job.vars ?? {}, name)) {
		return `the environment has a variable \`${name}\`, the name of its database's provisioning secret: the provisioning URL is a secret, and variables reach the build; delete the variable and keep the URL as a secret`
	}
	for (const [secret, url] of Object.entries(job.secrets ?? {})) {
		if (name === undefined ? !mayBeProvisioningUrl(url) : secret !== name || url === '') continue
		const copy = Object.entries(job.vars ?? {}).find(([, value]) => holdsProvisioningCredential(value, url))
		if (copy !== undefined) {
			return `the environment's variable \`${
				copy[0]
			}\` holds the database credential of the secret \`${secret}\`, its URL or its password, and variables reach the build; delete the variable`
		}
	}
	return null
}

/** The terminal and in-progress status polled from the container, and persisted by the runner Worker once terminal. */
export const runnerStatusSchema = z.object({
	runId: z.string(),
	state: runnerStateSchema,
	exitCode: z.number().finite().optional(),
	error: z.string().optional(),
	artifactState: z.enum(['complete', 'incomplete', 'not_applicable']).optional(),
	iamReconcile: runnerIamReconcileSchema.optional(),
	/** A preview: nothing was deployed and nothing may be applied from it. */
	dryRun: z.boolean().optional(),
	/** A failed run that changed neither data nor any Worker (`ProviderTerminalOutcome.untouched`). */
	untouched: z.boolean().optional(),
	/**
	 * The deferred code update the application Worker deployed with, in seconds, from a runner that pins it
	 * (`ProviderTerminalOutcome.codeUpdateDelaySeconds`); an older runner reports none. Cloudflare's range, whole seconds.
	 */
	codeUpdateDelaySeconds: z.number().int().min(0).max(86_400).optional(),
	startedAt: z.number().finite(),
	finishedAt: z.number().finite().optional(),
})

export type RunnerStatus = z.infer<typeof runnerStatusSchema>

export const RUNNER_PORT = 8080
export const RUNNER_RUN_PATH = '/run'
export const RUNNER_LOGS_PATH = '/logs'
export const RUNNER_STATUS_PATH = '/status'
export const RUNNER_HEALTH_PATH = '/health'
