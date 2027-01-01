// Publishing a run's snapshot (ADR-0050 §2): classify it against the environment's active snapshot, park a change of a
// category the protected environment chose (ADR-0083) until a human approves it, and publish with a compare-and-swap
// on the generation.

import { incompatibleMountChanges } from '@fabrika/app/contract'
import { canonicalJson, sha256Hex } from '@fabrika/auth-core'
import {
	type AccessChangeDto,
	APPROVAL_CATEGORIES,
	type ApprovalCategory,
	type ApprovalPolicy,
	CHANGE_SUBJECT_KINDS,
	DEFAULT_APPROVAL_CATEGORIES,
	gate,
	policyFromCategories,
	REVIEW_REASONS,
	SURFACE_NOTE_TOPICS,
	SURFACE_REACHES,
	waitingCategories,
} from '@fabrika/control-contract'
import { GitHubRequestError } from '@fabrika/github-app'
import type { MigrationDataLoss, MigrationDialect } from '@fabrika/platform-node/sql'
import type { ProviderApprovedAccess } from '@fabrika/provider-contract'
import { z } from 'zod'
import { consumerEdgeProblems, ownerEdgeProblems } from '../connectors'
import type { AppEnvRow, AppRow, ControlRepositories, RunRow } from '../db'
import { devLauncherRefusal } from '../dev/deploy'
import type { CommitSource } from '../github/source/commit-files'
import { SourceFailure, SourceRateLimited } from '../github/source/failure'
import type { LeaseFence } from '../lease'
import { mailCustodyRefusal } from '../mail-transport'
import { appEnvPolicy, appEnvSettings, countsGitHubReviews, isDefaultCategories } from './categories'
import { type AccessEffect, type AccessOutcome, classifyAccess, isJobStartLine } from './diff'
import { enforcementRefusal } from './enforcement'
import type { ImportGitHubReviews } from './plans/github'
import { activeCoverage } from './plans/parked'
import { AppliedMigrationsChanged, ContractMissing, readAccessSnapshot, readLockfile, snapshotReads, SnapshotRefused } from './read'
import { FrameworkReleaseRefused } from './readers'
import {
	type AccessSnapshot,
	type ActiveSnapshot,
	approvedAccess,
	approvedSnapshot,
	type MigrationEntry,
	parseSnapshot,
	serializePublished,
	serializeSnapshot,
	snapshotDigest,
} from './snapshot'
import type { StepUpRecord } from './step-up'

/**
 * What a run stores after classification: the diff, and the two digests an approval is bound to. A line classified
 * before lines carried facts has none, so a stored line is the DTO's shape.
 */
export interface StoredClassification {
	readonly outcome: AccessOutcome
	readonly changes: readonly AccessChangeDto[]
	readonly candidateDigest: string
	readonly baselineDigest: string
	/** The published run the candidate was compared with; null for the empty snapshot. */
	readonly baselineRunId: string | null
	readonly protected: boolean
	/**
	 * The categories the change was classified under (ADR-0083). Stored only when they are not the defaults, so a release
	 * before them still reads every other classification; absent reads as the defaults.
	 */
	readonly categories?: readonly ApprovalCategory[]
}

/** The categories a stored classification waits for: its own, or the defaults it was classified under. */
export function classificationCategories(classification: StoredClassification): readonly ApprovalCategory[] {
	return classification.categories ?? DEFAULT_APPROVAL_CATEGORIES
}

/**
 * The policy a stored classification is gated by. It stores the waiting categories only: with no plan entries `plan`
 * waits as `person` does, so the list decides as the policy would.
 */
export function classificationPolicy(classification: StoredClassification): ApprovalPolicy {
	return policyFromCategories(classificationCategories(classification))
}

/** A human's approval of one classified change: valid only for these two digests (ADR-0050 §5). */
export interface StoredApproval {
	readonly principalId: string
	readonly label: string
	readonly approvedAt: number
	readonly candidateDigest: string
	readonly baselineDigest: string
	/** The passkey assertion the approval carried, when deciding the run took one (ADR-0050 §5). */
	readonly stepUp?: StepUpRecord
	/**
	 * Set on every approval of a run a setup request started, the one given before the run existed included: what the run
	 * deploys with, as it stood then (`deployedWith`). Once the protection or the registration changed, the run fails.
	 */
	readonly deployedWith?: string
}

/** What a run of the environment deploys with besides its commit: the registration and the protection, as one digest. */
export function deployedWith(app: PublishedApp, appEnv: Pick<AppEnvRow, 'generation' | 'protection_revision'>): string {
	return `sha256:${
		sha256Hex(canonicalJson({
			repoUrl: app.repo_url,
			defaultBranch: app.default_branch,
			workerDir: app.worker_dir,
			buildCmd: app.build_cmd,
			configPath: app.config_path,
			githubConnectionId: app.github_connection_id,
			githubInstallationId: app.github_installation_id,
			generation: appEnv.generation,
			protectionRevision: appEnv.protection_revision,
		}))
	}`
}

/** Whether the run still deploys with what the approval was given for; true for one that binds only the access digests. */
export const deploysAsApproved = (approval: StoredApproval, app: PublishedApp, appEnv: AppEnvRow): boolean =>
	approval.deployedWith === undefined || approval.deployedWith === deployedWith(app, appEnv)

type PublishedApp = Pick<
	AppRow,
	'id' | 'repo_url' | 'default_branch' | 'worker_dir' | 'build_cmd' | 'config_path' | 'github_connection_id' | 'github_installation_id'
>

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/)

const review = z.literal('closer').optional()

/**
 * A change line. A run classified before lines carried an effect stored `widens: boolean`. Such a line reads as
 * `widens` or `narrows`, except a job a form or a mutation starts, which already widened nothing and is `neutral`.
 */
const subjectSchema = z.object({
	kind: z.enum(CHANGE_SUBJECT_KINDS),
	name: z.string(),
	method: z.enum(['GET', 'POST']).optional(),
	path: z.string().optional(),
}).strict()

const audienceSchema = z.object({
	reach: z.enum(SURFACE_REACHES),
	mount: z.string().optional(),
	requirement: z.string().nullable(),
	callers: z.array(z.string()).optional(),
}).strict()

export const changeSchema: z.ZodType<AccessChangeDto, z.ZodTypeDef, unknown> = z.union([
	z.object({
		effect: z.enum(['widens', 'narrows', 'neutral']),
		line: z.string(),
		review,
		reason: z.enum(REVIEW_REASONS).optional(),
		environmentOrigins: z.literal(true).optional(),
		rule: z.string().min(1).optional(),
		subject: subjectSchema.optional(),
		audience: audienceSchema.optional(),
		consequence: z.object({ kind: z.literal('starts-job'), job: z.string() }).strict().optional(),
		inRow: z.string().optional(),
		states: z.array(z.enum(SURFACE_NOTE_TOPICS)).optional(),
		statement: z.object({
			file: z.string().min(1),
			digest: z.string().min(1),
			change: z.enum(['added', 'removed']),
			replaces: z.string().min(1).optional(),
		}).strict().optional(),
	}).strict(),
	z.object({ widens: z.boolean(), line: z.string(), review }).strict().transform(({ widens, line, review }): AccessChangeDto => ({
		effect: widens ? 'widens' : isJobStartLine(line) ? 'neutral' : 'narrows',
		line,
		...(review === undefined ? {} : { review }),
	})),
])

/** A run classified before the outcome was renamed stored `unchanged` for `none` and `removal` for `no-widening`. */
function storedOutcome(outcome: AccessOutcome | 'unchanged' | 'removal'): AccessOutcome {
	return outcome === 'unchanged' ? 'none' : outcome === 'removal' ? 'no-widening' : outcome
}

const classificationSchema = z.object({
	outcome: z.enum(['none', 'no-widening', 'widening', 'unchanged', 'removal']).transform(storedOutcome),
	changes: z.array(changeSchema),
	candidateDigest: digest,
	baselineDigest: digest,
	baselineRunId: z.string().min(1).nullable(),
	protected: z.boolean(),
	categories: z.array(z.enum(APPROVAL_CATEGORIES)).optional(),
}).strict() satisfies z.ZodType<StoredClassification, z.ZodTypeDef, unknown>

// Not strict: a later release records more about an approval (its step-up), which a rolled-back Control drops; the
// two digests it approved are what binds it.
const approvalSchema = z.object({
	principalId: z.string().min(1),
	label: z.string(),
	approvedAt: z.number().int(),
	candidateDigest: digest,
	baselineDigest: digest,
	stepUp: z.object({ credentialId: z.string().min(1), at: z.number().int() }).optional(),
	deployedWith: digest.optional(),
}) satisfies z.ZodType<StoredApproval>

export const parseClassification = (raw: string): StoredClassification => classificationSchema.parse(JSON.parse(raw))
/** Stored change lines, as a classification stores them (an approval plan's). */
export const parseChanges = (raw: string): AccessChangeDto[] => z.array(changeSchema).parse(JSON.parse(raw))
export const parseApproval = (raw: string): StoredApproval => approvalSchema.parse(JSON.parse(raw))

/** The steps of a deploy invocation this module needs: its fenced writes and its step boundary. */
export interface PublicationInvocation {
	readonly signal: AbortSignal
	boundary(): Promise<RunRow>
	write(mutation: (fence: LeaseFence) => Promise<boolean>): Promise<void>
	fence(): LeaseFence
}

export interface PublicationInput {
	readonly run: RunRow
	readonly app: PublishedApp
	/** The repository-relative application root the provider executes from (`ControlProvider.applicationRoot`); null is invalid. */
	readonly root: string | null
	/**
	 * The provider's dialect (`ControlProvider.applicationDialect`). The snapshot's own storage overrides it when the read
	 * classifies the migrations (`readAccessSnapshot`): Postgres through Hyperdrive on Cloudflare.
	 */
	readonly dialect: MigrationDialect
	readonly commitSha: string
	readonly sourceBinding?: { readonly connectionId: string; readonly installationId: number }
	/**
	 * A dev bootstrap's own workspace publication: the candidate is classified against it rather than against the
	 * environment's, which follows whichever workspace bootstrapped last. The compare-and-swap still names the
	 * environment's generation.
	 */
	readonly workspaceBaseline?: { readonly runId: string; readonly snapshot: AccessSnapshot } | null
	/** Refuse a candidate the placement cannot serve before it becomes any publisher's source of truth. */
	validateAccess?(access: ProviderApprovedAccess, environment: AppEnvRow): Promise<void>
	/** Why the build cannot install from the commit's `bun.lock` (`ControlProvider.lockfileRefusal`), or null. */
	lockfileRefusal?(lockfile: string): string | null
	/** The provider runs a contract's private services (`ControlProvider.servesServices`); absent, a contract declaring one is refused. */
	readonly servesServices?: true
	log(line: string): void
	/**
	 * A non-person asked for the run on a protected environment under `deploy-request: person` (ADR-0050 §4): it parks
	 * whatever its lines, with the reason `requested`, unless a person's approval covers its digests. So does the run of
	 * an approved setup request, which a person confirmed for what it showed and nothing else.
	 */
	readonly requested?: boolean
	/**
	 * The digest of the snapshot a failed migration's rollback deploy returns to: the one the run it redeploys published
	 * (ADR-0069 §3). A candidate with that digest is published without an approval, since the environment ran it.
	 */
	readonly returnTo?: string
}

export type PublicationResult =
	| { readonly kind: 'published'; readonly classification: StoredClassification; readonly candidate: PublishedCandidate }
	| { readonly kind: 'parked'; readonly classification: StoredClassification }

/**
 * The snapshot a run published. `dataLossRead` is false for a snapshot stored before this invocation that records no
 * `dataLoss`: a release before the data classifier stored none whatever its migrations do, so absent is not "none".
 */
export interface PublishedCandidate {
	readonly snapshot: AccessSnapshot
	readonly dataLossRead: boolean
}

/** A publication that keeps losing its compare-and-swap is someone else's change landing each time; stop and retry later. */
const MAX_PUBLICATION_ATTEMPTS = 3

/**
 * Read (or reuse) the run's snapshot, classify it against the environment's active snapshot and publish it, or park the
 * run on a protected environment when a line needs closer review and no approval covers the change. A lost compare-and-swap classifies again against the new active snapshot, so an
 * approval for the old baseline no longer counts (ADR-0050 §2).
 */
export async function publishRunSnapshot(
	deps: {
		readonly repositories: ControlRepositories
		readonly commits: CommitSource
		/** Imports the approving GitHub reviews of the deployed range; absent where Control cannot read them. */
		readonly githubReviews?: ImportGitHubReviews
	},
	invocation: PublicationInvocation,
	input: PublicationInput,
): Promise<PublicationResult> {
	const runs = deps.repositories.runs
	const stored = input.run.snapshot_json
	const candidate = stored === null ? await readCandidate(deps, invocation, input) : parseSnapshot(await runs.document(stored))
	const publishedCandidate: PublishedCandidate = { snapshot: candidate, dataLossRead: stored === null || candidate.dataLoss !== undefined }
	// A run whose snapshot was stored without a contract, before those were refused, is refused like a new one.
	const access = approvedAccess(candidate)
	if (access === undefined) {
		const missing = new ContractMissing()
		input.log(`access: ${missing.message}`)
		throw missing
	}
	for (let attempt = 0; attempt < MAX_PUBLICATION_ATTEMPTS; attempt++) {
		const run = await invocation.boundary()
		const appEnv = await requireAppEnv(deps.repositories, run)
		const published = approvedSnapshot(appEnv)
		const baseline = input.workspaceBaseline
		const active: ActiveSnapshot = baseline === undefined || baseline === null
			? published
			: { runId: baseline.runId, generation: published.generation, snapshot: baseline.snapshot }
		await assertConnectorEdges(deps.repositories.registry, run, candidate, active, input.log)
		assertMountCompatibility(candidate, active, input.log)
		assertDevLauncher(candidate, appEnv, input.log)
		assertOwnedDatabaseUnprotected(candidate, appEnv, input.log)
		await assertStorageKept(candidate, published, appEnv, deps.repositories.runs, input.log)
		await assertMailCustody(deps.repositories.runs, run, candidate, published, input.log)
		assertEnforced(candidate, input.log)
		assertServicesServed(candidate, input.servesServices === true, input.log)
		await input.validateAccess?.(access, appEnv)
		const classification = classify(active, candidate, appEnv)
		logClassification(input.log, classification, appEnv.env)
		const serialized = JSON.stringify(classification)
		const requested = classification.protected && input.requested === true
		const returning = input.returnTo !== undefined && classification.candidateDigest === input.returnTo
		const approved = approves(run, classification, input.app, appEnv, active)
		// A plan counts only where nothing else lets the run through, so a run a person approved consumes no entry.
		const planned = classification.protected && !returning && !requested && !approved
		let coverage = planned ? (await activeCoverage(deps.repositories, appEnv, active.snapshot, candidate))?.coverage ?? null : null
		if (
			planned && baseline === undefined && deps.githubReviews !== undefined && countsGitHubReviews(appEnv)
			&& gate({ lines: classification.changes }, appEnvPolicy(appEnv), coverage ?? undefined).kind !== 'pass'
		) {
			// Read the entries again even after a failure: a pull request imported before it counts.
			await importReviewsFailClosed(deps.githubReviews, {
				appEnv,
				candidateCommit: input.commitSha,
				signal: invocation.signal,
				log: input.log,
			})
			coverage = (await activeCoverage(deps.repositories, appEnv, active.snapshot, candidate))?.coverage ?? null
		}
		if (
			classification.protected && !returning
			&& (requested || gate({ lines: classification.changes }, appEnvPolicy(appEnv), coverage ?? undefined).kind !== 'pass')
			&& !approved
		) {
			// Never a second wait for it: nobody who reads the run is told what changed, and a page opened before could approve it.
			if (run.approval_json !== null && !deploysAsApproved(parseApproval(run.approval_json), input.app, appEnv)) {
				throw new Error(
					`the registration, the protection or the published access of \`${appEnv.env}\` changed since this deploy was approved; deploy the commit again`,
				)
			}
			// Each park waits afresh: a run classified again with other digests is a new item for the person (ADR-0050 §4).
			const park: { readonly reason: 'requested' | null; readonly ttlSeconds: number } = {
				reason: requested ? 'requested' : null,
				ttlSeconds: appEnvSettings(appEnv).requestTtlHours * 3600,
			}
			await invocation.write((fence) => runs.parkRunForApproval(run.id, serialized, park, fence))
			input.log(
				requested
					? `access: an agent or a key asked for this deploy; waiting for a person with access.approve to approve it on \`${appEnv.env}\``
					: `access: waiting for a human with access.approve to approve this change on \`${appEnv.env}\``,
			)
			return { kind: 'parked', classification }
		}
		await invocation.write((fence) => runs.recordRunClassification(run.id, serialized, fence))
		if (returning) input.log('access: a rollback deploy returns to the snapshot the environment ran before; it needs no new approval')
		const expected = { generation: active.generation, protectionRevision: appEnv.protection_revision }
		const used = coverage?.used() ?? []
		const snapshot = { json: serializePublished(candidate), framework: candidate.framework ?? null, storage: candidate.storage ?? null }
		if (await runs.publishRunSnapshot(run.id, expected, snapshot, invocation.fence(), used)) {
			if (used.length > 0) {
				input.log(`access: ${used.length} approved plan entr${used.length === 1 ? 'y' : 'ies'} covered what would have waited; consumed`)
			}
			input.log(`access: published as generation ${active.generation + 1} of \`${appEnv.env}\``)
			return { kind: 'published', classification, candidate: publishedCandidate }
		}
		input.log('access: another publication, registry write or protection change landed first; classifying again')
	}
	throw new Error(`run ${input.run.id} lost the publication of its snapshot ${MAX_PUBLICATION_ATTEMPTS} times`)
}

/** An import that fails counts no further review, and the lines wait; the line names no error object, which may carry a URL. */
async function importReviewsFailClosed(importReviews: ImportGitHubReviews, input: Parameters<ImportGitHubReviews>[0]): Promise<void> {
	try {
		await importReviews(input)
	} catch (error) {
		if (input.signal.aborted) throw error
		input.log(
			error instanceof GitHubRequestError
				? `access: GitHub reviews could not be read (GitHub answered ${error.status}), so no further review counts`
				: 'access: GitHub reviews could not be imported, so no further review counts',
		)
	}
}

function classify(active: ActiveSnapshot, candidate: AccessSnapshot, appEnv: AppEnvRow): StoredClassification {
	const categories = waitingCategories(appEnvPolicy(appEnv))
	return {
		...classifyAccess(active.snapshot, candidate),
		candidateDigest: snapshotDigest(candidate),
		baselineDigest: snapshotDigest(active.snapshot),
		baselineRunId: active.runId,
		protected: appEnv.protected === 1,
		...(isDefaultCategories(categories) ? {} : { categories }),
	}
}

async function readCandidate(
	deps: { readonly repositories: ControlRepositories; readonly commits: CommitSource },
	invocation: PublicationInvocation,
	input: PublicationInput,
): Promise<AccessSnapshot> {
	// A dev bootstrap migrates its workspace's sandbox, which the environment's succeeded runs do not describe.
	const applied = input.workspaceBaseline === undefined ? await appliedMigrations(deps.repositories.runs, input.run) : []
	const snapshot = await readAtCommit(deps, invocation.signal, input, applied, input.lockfileRefusal)
	await invocation.write((fence) => deps.repositories.runs.recordRunSnapshot(input.run.id, serializeSnapshot(snapshot), fence))
	return snapshot
}

/**
 * The data changes of a stored candidate whose `dataLoss` was not read (`PublishedCandidate`): its commit read again
 * with this release's classifier. Null when the commit cannot be read again, or no longer holds those migration files.
 */
export async function rereadDataLoss(
	deps: { readonly repositories: ControlRepositories; readonly commits: CommitSource },
	signal: AbortSignal,
	input: PublicationInput,
	candidate: AccessSnapshot,
): Promise<readonly MigrationDataLoss[] | null> {
	let reread: AccessSnapshot
	try {
		reread = await readAtCommit(deps, signal, input, [])
	} catch {
		signal.throwIfAborted()
		return null
	}
	const same = reread.migrations.length === candidate.migrations.length
		&& reread.migrations.every((entry, index) =>
			entry.name === candidate.migrations[index]?.name && entry.checksum === candidate.migrations[index]?.checksum
		)
	return same ? reread.dataLoss ?? [] : null
}

/**
 * The migrations the environment's database applied, as the snapshot of its last succeeded run records them. Not the
 * published snapshot: a publication precedes the provider, and a run that failed after it may not have run its
 * migrations, so its files may still be edited. A succeeded snapshot this release cannot read holds none.
 */
export async function appliedMigrations(runs: ControlRepositories['runs'], run: RunRow): Promise<readonly MigrationEntry[]> {
	return (await runningSnapshot(runs, run))?.migrations ?? []
}

async function readAtCommit(
	deps: { readonly repositories: ControlRepositories; readonly commits: CommitSource },
	signal: AbortSignal,
	input: PublicationInput,
	applied: readonly MigrationEntry[],
	lockfileRefusal?: (lockfile: string) => string | null,
): Promise<AccessSnapshot> {
	try {
		const root = input.root
		if (root === null) {
			throw new SnapshotRefused('root-invalid')
		}
		const commit = await deps.commits.open({
			repoUrl: input.app.repo_url,
			commitSha: input.commitSha,
			wanted: snapshotReads(root),
			...(input.sourceBinding === undefined ? {} : { sourceBinding: input.sourceBinding }),
			signal,
		})
		const settled = approvedSnapshot(await requireAppEnv(deps.repositories, input.run)).snapshot.migrations
		const snapshot = await readAccessSnapshot(commit, root, input.app.id, { settled, applied, dialect: input.dialect })
		// Before the build, which would fail the frozen install with the installer's own error and no hint at the base.
		const refusal = lockfileRefusal === undefined ? null : lockfileRefusal(await readLockfile(commit, root))
		if (refusal !== null) throw new Error(refusal)
		return snapshot
	} catch (error) {
		signal.throwIfAborted()
		if (error instanceof ContractMissing) input.log(`access: ${error.message}`)
		// Its line names only versions the release pattern admitted and fixed file names, never other checkout text.
		if (error instanceof FrameworkReleaseRefused) input.log(`access: ${error.message}`)
		if (error instanceof SnapshotRefused) input.log(`access: ${error.message}; ${refusalHint(error)}`)
		if (error instanceof AppliedMigrationsChanged) { for (const line of error.lines) input.log(`access: ${line}`) }
		if (error instanceof SourceRateLimited) input.log(`access: the commit's files cannot be read: ${error.message}`)
		else if (error instanceof SourceFailure) input.log(`access: the commit's files cannot be read (${error.code})`)
		throw error
	}
}

/** Where the author finds what the run log does not name: the checkout's text stays out of the log. */
function refusalHint(error: SnapshotRefused): string {
	// `fabrika db migrate` names them too, but only on Postgres: on Cloudflare the object migrates itself and it runs nothing.
	if (error.code === 'config-unreadable') return '`fabrika-check` names the `database` of fabrika.config.ts it cannot read (rule cloudflare-database)'
	return error.code === 'migrations-refused' || error.code === 'migrations-unreadable'
		? '`fabrika-check` names each refused statement by file and line (rule migration-refused)'
		: '`fabrika-check` names the problems'
}

/** A deploy that would break a connector edge fails, whoever approves it: the consumer would stop working. */
export class ConnectorEdgeRefused extends Error {
	constructor(readonly problems: readonly string[]) {
		super(`the deploy breaks ${problems.length} connector edge${problems.length === 1 ? '' : 's'}`)
		this.name = 'ConnectorEdgeRefused'
	}
}

async function assertConnectorEdges(
	registry: ControlRepositories['registry'],
	run: RunRow,
	candidate: AccessSnapshot,
	active: ActiveSnapshot,
	log: (line: string) => void,
): Promise<void> {
	const problems = [
		...(candidate.contract === null ? [] : await consumerEdgeProblems(registry, run.app_id, run.env, candidate.contract)),
		...await ownerEdgeProblems(registry, run.app_id, run.env, candidate.contract, active.snapshot.contract),
	]
	if (problems.length === 0) return
	for (const problem of problems) log(`access: connector: ${problem}`)
	throw new ConnectorEdgeRefused(problems)
}

/** A `dev` environment starts the dev launcher, which an older framework release lacks: refused before anything publishes. */
function assertDevLauncher(candidate: AccessSnapshot, appEnv: AppEnvRow, log: (line: string) => void): void {
	if (appEnv.kind !== 'dev') return
	const refusal = devLauncherRefusal(candidate.framework)
	if (refusal === null) return
	log(`access: ${refusal}`)
	throw new FrameworkReleaseRefused(refusal)
}

/**
 * Until an owned database's destructive migrations are a marker the approval shows (ADR-0098 rule 4), no protected
 * environment publishes one: the platform reads none of its migrations, so nobody would be asked about one.
 */
export const OWNED_DATABASE_PROTECTED =
	"the application owns its database (database: 'owned'), and a protected environment publishes no such contract until its destructive migrations are declared to the approval (ADR-0098 rule 4); deploy it to an unprotected environment"

/** The contract owns its database and the environment is protected: refused before anything publishes, whoever approves. */
export class OwnedDatabaseProtected extends Error {
	override readonly name = 'OwnedDatabaseProtected'

	constructor() {
		super(OWNED_DATABASE_PROTECTED)
	}
}

/** Why no environment of this protection may publish the candidate whoever approves it, as far as the candidate alone says; or null. */
export function unpublishable(
	candidate: AccessSnapshot,
	environment: { readonly protected: number; readonly servesServices: boolean },
): string | null {
	if (environment.protected === 1 && candidate.contract?.database === 'owned') return OWNED_DATABASE_PROTECTED
	const services = Object.keys(candidate.contract?.services ?? {})
	if (services.length > 0 && !environment.servesServices) return new ServicesUnsupported(services).message
	return enforcementRefusal(candidate.contract, candidate.framework)
}

/** Read with the environment's row of this attempt, so a protection that landed since the read refuses it too. */
function assertOwnedDatabaseUnprotected(candidate: AccessSnapshot, appEnv: AppEnvRow, log: (line: string) => void): void {
	if (appEnv.protected !== 1 || candidate.contract?.database !== 'owned') return
	log(`access: ${OWNED_DATABASE_PROTECTED}`)
	throw new OwnedDatabaseProtected()
}

/** The candidate keeps its data elsewhere than the environment's deployed version: refused before anything publishes, whoever approves. */
export class StorageChangeRefused extends Error {
	override readonly name = 'StorageChangeRefused'
}

const storageName = (
	storage: AccessSnapshot['storage'],
): string => (storage === undefined ? "its provider's default storage" : `\`${storage}\` storage`)

/**
 * An environment keeps the storage a run of it may have served from (`AccessSnapshot.storage`): no deploy moves its data
 * between two stores, so a candidate that names another would start the application on an empty one. A Control older than
 * the release that reads a storage reads none from every commit, so this also stops a rolled-back Control from moving a
 * deployed environment back to its provider's default.
 *
 * Control's record of runs decides (`mayHaveServed`), not the publication: a publication precedes the provider, so an
 * environment whose every deploy stopped before it changed anything has published a storage it never served from, and
 * refusing the change would leave it no commit to deploy (a first deploy on a platform that could not read the commit's
 * storage). A run whose provider deploy succeeded counts even when a later step failed it, and so does a failed one that
 * did not report that it changed nothing: its version may serve and hold rows.
 *
 * A suspended environment keeps its storage too: each storage is taken offline its own way, so a deploy onto the other
 * one would serve while Control shows the environment offline.
 *
 * Null when the candidate keeps the storage, or nothing of the environment can have served yet. The pull request check and a
 * plan refuse with the same words (`pull-request-check.ts`, `plans/read.ts`).
 */
export async function storageChangeRefusal(
	candidate: Pick<AccessSnapshot, 'storage'>,
	published: ActiveSnapshot,
	appEnv: Pick<AppEnvRow, 'app_id' | 'env' | 'created_at' | 'suspended_at'>,
	runs: Pick<ControlRepositories['runs'], 'mayHaveServed'>,
): Promise<string | null> {
	if (!changesStorage(candidate, published)) return null
	const change = `environment \`${appEnv.env}\` keeps its data in ${storageName(published.snapshot.storage)}, and this commit's snapshot names ${
		storageName(candidate.storage)
	}`
	if (!(await runs.mayHaveServed(appEnv))) {
		return appEnv.suspended_at === null ? null : `${change}: a suspended environment keeps its storage; resume it first`
	}
	return `${change}: an environment's storage never changes once a run of it deployed, or failed without reporting that it changed nothing (a platform release that cannot read the commit's storage reads the provider's default; upgrade the platform), so deploy a change of storage to a new environment`
}

const changesStorage = (candidate: Pick<AccessSnapshot, 'storage'>, published: ActiveSnapshot): boolean =>
	published.runId !== null && published.snapshot.storage !== candidate.storage

/**
 * Read under the run lease this publication holds, so no other run deploys between the check and the write. An admitted
 * change says what it leaves behind: a failed deploy may have created something in the earlier storage before it stopped.
 */
async function assertStorageKept(
	candidate: AccessSnapshot,
	published: ActiveSnapshot,
	appEnv: AppEnvRow,
	runs: ControlRepositories['runs'],
	log: (line: string) => void,
): Promise<void> {
	const refusal = await storageChangeRefusal(candidate, published, appEnv, runs)
	if (refusal !== null) {
		log(`access: ${refusal}`)
		throw new StorageChangeRefused(refusal)
	}
	if (!changesStorage(candidate, published)) return
	log(
		`access: environment \`${appEnv.env}\` changes from ${storageName(published.snapshot.storage)} to ${
			storageName(candidate.storage)
		}, which it may because every deploy of it stopped before it changed anything; what a failed deploy already created for the earlier storage stays at the provider, neither moved nor deleted`,
	)
}

/**
 * Refused before anything publishes: a published candidate would itself count as the custody the next deploy reads. The
 * environment holds what it published and what it runs: a publication whose deploy failed leaves the older version
 * running, and redeploying that version keeps its custody.
 */
async function assertMailCustody(
	runs: ControlRepositories['runs'],
	run: RunRow,
	candidate: AccessSnapshot,
	published: ActiveSnapshot,
	log: (line: string) => void,
): Promise<void> {
	const running = await runningSnapshot(runs, run)
	const held = running === null ? [published.snapshot] : [published.snapshot, running]
	const refusal = mailCustodyRefusal(held, candidate)
	if (refusal === null) return
	log(`access: ${refusal}`)
	throw new FrameworkReleaseRefused(refusal)
}

/** A contract that states authority the pinned release would not enforce: refused before anything publishes. */
function assertEnforced(candidate: AccessSnapshot, log: (line: string) => void): void {
	const refusal = enforcementRefusal(candidate.contract, candidate.framework)
	if (refusal === null) return
	log(`access: ${refusal}`)
	throw new FrameworkReleaseRefused(refusal)
}

/** The stored snapshot of the environment's last succeeded run that stored one, as `readableSnapshot` reads it. */
export async function runningSnapshot(runs: ControlRepositories['runs'], run: RunRow): Promise<AccessSnapshot | null> {
	const running = await runs.getLatestSucceededRunWithSnapshot({ appId: run.app_id, env: run.env })
	return running === null || running.snapshot_json === null ? null : readableSnapshot(await runs.document(running.snapshot_json))
}

/**
 * Another run's stored snapshot, or null when this release cannot read it (a newer Control wrote it). Reading it as
 * holding no custody can only refuse a candidate, never hand the credential.
 */
export function readableSnapshot(raw: string | null): AccessSnapshot | null {
	if (raw === null) return null
	try {
		return parseSnapshot(raw)
	} catch {
		return null
	}
}

/** A deploy that breaks a mount's promise of backward compatibility fails, whoever approves it: its callers would break. */
/** The contract declares a private service the environment's provider does not run (ADR-0097 §9). */
export class ServicesUnsupported extends Error {
	constructor(readonly services: readonly string[]) {
		super(
			`the contract declares the private service${services.length === 1 ? '' : 's'} ${
				services.map((name) => `\`${name}\``).join(', ')
			}, which this environment's provider does not run`,
		)
		this.name = 'ServicesUnsupported'
	}
}

export function assertServicesServed(candidate: AccessSnapshot, served: boolean, log: (line: string) => void): void {
	const services = Object.keys(candidate.contract?.services ?? {})
	if (served || services.length === 0) return
	const refusal = new ServicesUnsupported(services)
	log(`access: ${refusal.message}`)
	throw refusal
}

export class MountCompatibilityRefused extends Error {
	constructor(readonly problems: readonly string[]) {
		super(`the deploy breaks ${problems.length} promise${problems.length === 1 ? '' : 's'} of a backward-compatible mount`)
		this.name = 'MountCompatibilityRefused'
	}
}

function assertMountCompatibility(candidate: AccessSnapshot, active: ActiveSnapshot, log: (line: string) => void): void {
	const before = active.snapshot.contract
	const problems = before === null || candidate.contract === null ? [] : incompatibleMountChanges(before, candidate.contract)
	if (problems.length === 0) return
	for (const problem of problems) log(`access: compatibility: ${problem}`)
	throw new MountCompatibilityRefused(problems)
}

/**
 * The approval on the run counts only for the candidate and baseline it was given for, and one of a setup request's run
 * only while the run deploys with what stood then. A run that already published the candidate under it keeps it.
 */
function approves(run: RunRow, classification: StoredClassification, app: PublishedApp, appEnv: AppEnvRow, active: ActiveSnapshot): boolean {
	if (run.approval_json === null) return false
	const approval = parseApproval(run.approval_json)
	if (approval.deployedWith !== undefined) {
		if (active.runId === run.id && classification.baselineDigest === approval.candidateDigest) {
			return classification.candidateDigest === approval.candidateDigest
		}
		if (!deploysAsApproved(approval, app, appEnv)) return false
	}
	return approval.candidateDigest === classification.candidateDigest && approval.baselineDigest === classification.baselineDigest
}

async function requireAppEnv(repositories: ControlRepositories, run: RunRow): Promise<AppEnvRow> {
	const appEnv = await repositories.registry.getAppEnv(run.app_id, run.env)
	if (appEnv === null) throw new Error(`app environment ${run.app_id}/${run.env} disappeared during the deploy`)
	return appEnv
}

function logClassification(log: (line: string) => void, classification: StoredClassification, env: string): void {
	const count = (effect: AccessEffect) => classification.changes.filter((change) => change.effect === effect).length
	const summary = classification.outcome === 'none'
		? 'no access change'
		: classification.outcome === 'widening'
		? `access widens${classification.protected ? ` on protected \`${env}\`` : ''}`
		: count('narrows') > 0
		? 'access only narrows'
		: 'access neither widens nor narrows'
	const closer = classification.changes.filter((change) => change.review === 'closer').length
	// Counts only: the change lines quote the checkout, and the approval page shows them.
	log(
		`access: ${summary} (${classification.changes.length} changes, ${count('widens')} widening, ${count('narrows')} narrowing, ${
			count('neutral')
		} unchanged, ${closer} needing closer review; against ${
			classification.baselineRunId === null ? 'nothing published' : `run ${classification.baselineRunId}`
		})`,
	)
}
