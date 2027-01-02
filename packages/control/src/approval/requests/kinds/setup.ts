// A new application from its registration to its first deploy as ONE request (ADR-0083 §8): the registration, the
// variables and secrets of its one environment, the people who gain a role, and a deploy of one commit, in that order, under the approver's
// authority. A person decides the whole of it once. The values are sealed together under the request's own purpose. The
// access the commit publishes is read when it is asked for and again before it executes, and the run carries the
// approval of exactly that access, so a commit that reads differently by then parks for a person as any other.
// A step that fails stops the rest and takes nothing back: the request says what was done.

import { appEnvironmentId, canonicalJson } from '@fabrika/auth-core'
import {
	type AccessChangeDto,
	type AccessMapRoleDto,
	type ApprovalRequestStep,
	changeCategories,
	CONTROL_ACTIONS,
	type PolicyCategory,
} from '@fabrika/control-contract'
import type { JsonValue } from '@fabrika/provider-contract'
import { z } from 'zod'
import { fail } from '../../../api/domain'
import { assertAppVarWritable, putAppVarUseCase } from '../../../api/registry/configuration'
import { assertNoFrameworkReference, assertUnmanagedName, triggerRefInput } from '../../../api/registry/validation'
import { createManualRun } from '../../../api/runs'
import { putAppSecretUseCase, requireVault } from '../../../api/vault'
import { SourceFailure, SourceRateLimited } from '../../../github/source/failure'
import { VaultSecretNotFoundError } from '../../../vault'
import { snapshotAccessMap } from '../../access-map'
import { grantsWait } from '../../categories'
import { classifyAccess } from '../../diff'
import { MAX_CHANGES_BYTES } from '../../plans/api'
import { readCommitSnapshot } from '../../plans/read'
import { changeSchema, deployedWith, unpublishable } from '../../publish'
import { AppliedMigrationsChanged, ContractMissing, SnapshotRefused } from '../../read'
import { FrameworkReleaseRefused } from '../../readers'
import { MAX_REQUEST_MESSAGE_CHARS, mergeTarget } from '../../request'
import { type AccessSnapshot, EMPTY_SNAPSHOT, snapshotDigest } from '../../snapshot'
import {
	type RequestActionContext,
	type RequestExecution,
	type RequestExecutionContext,
	requestKind,
	type RequestKindContext,
	type RequestOutcome,
} from '../kind'
import {
	accessBefore,
	accessBeforeOf,
	accessFacts,
	accessProblems,
	assertFirstGrants,
	type FirstGrant,
	firstGrantsField,
	givenRoles,
	giveRole,
	grantName,
	peopleIn,
	refuseNonAdministrator,
	rolesOf,
	writeFirstSchema,
} from './access'
import {
	admitRegistration,
	executeRegistration,
	followRegistration,
	isRegisteredAs,
	newRegistration,
	registrationBeforeOf,
	registrationFacts,
	registrationInput,
} from './registration'
import { afterCreation, environmentRaw } from './registry'
import { holdsNewSecret, requestSecretPurpose, requireFollowableNewSecrets, secretFingerprint } from './secrets'
import { agentText, outcomeOf, ownText, registryContext } from './shared'

/** The values one request may set; an application that needs more asks for the rest once it is registered. */
const MAX_VALUES = 50
const COMMIT_READ_TIMEOUT_MS = 60_000

const valueName = z.string().min(1).max(256)
const variablesField = z.array(z.object({ name: valueName, value: z.string().min(1), notSecret: z.boolean().optional() })).max(MAX_VALUES).optional()
const deployField = z.object({ commit: z.string().regex(/^[0-9a-f]{40}$/, 'a deploy names one commit by its full SHA, 40 hex characters') })
	.optional()

const setupAsked = z.object({
	application: registrationInput,
	variables: variablesField,
	secrets: z.array(z.object({ name: valueName, value: z.string() })).max(MAX_VALUES).optional(),
	grants: firstGrantsField,
	deploy: deployField,
})
type SetupAsked = z.infer<typeof setupAsked>

/** The stored input: every secret by its name, length and fingerprint, and where their values wait sealed, never a value. */
const setupInput = z.object({
	application: registrationInput,
	variables: variablesField,
	secrets: z.object({
		ref: z.string().min(1),
		values: z.array(z.object({ name: z.string(), length: z.number().int().nonnegative(), fingerprint: z.string().regex(/^[0-9a-f]{8}$/) })),
	}).optional(),
	grants: firstGrantsField,
	deploy: deployField,
})
type SetupInput = z.infer<typeof setupInput>

/** What the deploy of the commit publishes over nothing: the lines a person approves, and the digests the run is held to. */
const deployBefore = z.object({
	candidateDigest: z.string(),
	baselineDigest: z.string(),
	message: z.string(),
	changes: z.array(changeSchema),
})
type DeployBefore = z.infer<typeof deployBefore>

const setupBefore = z.union([
	newRegistration.extend({ deploy: deployBefore.nullable(), access: accessBefore.optional() }),
	z.object({ exists: z.literal(true) }),
])
type SetupBefore = z.infer<typeof setupBefore>
type NewBefore = Exclude<SetupBefore, { exists: true }>

const STEP_NAMES = ['register', 'variables', 'secrets', 'access', 'deploy'] as const
type StepName = (typeof STEP_NAMES)[number]

/** What became of each step; `set` names what a step that stopped in the middle had written. */
const setupResult = z.object({
	steps: z.array(z.object({
		step: z.enum(STEP_NAMES),
		outcome: z.enum(['done', 'failed', 'not-started']),
		set: z.array(z.string()).optional(),
	})),
	runId: z.string().optional(),
})
type SetupResult = z.infer<typeof setupResult>

/** The steps the request holds, in the order they run: what one needs exists by then. */
function stepsOf(input: SetupInput): readonly StepName[] {
	return [
		'register',
		...(input.variables === undefined || input.variables.length === 0 ? [] : ['variables' as const]),
		...(input.secrets === undefined ? [] : ['secrets' as const]),
		...(grantsOf(input).length === 0 ? [] : ['access' as const]),
		...(input.deploy === undefined ? [] : ['deploy' as const]),
	]
}

const grantsOf = (input: Pick<SetupInput, 'grants'>): readonly FirstGrant[] => input.grants ?? []

function assertValues(c: RequestActionContext, asked: SetupAsked): void {
	const variables = (asked.variables ?? []).map(({ name }) => name)
	const secrets = (asked.secrets ?? []).map(({ name }) => name)
	const all = [...variables, ...secrets]
	const repeated = all.find((name, index) => all.indexOf(name) !== index)
	if (repeated !== undefined) fail(400, `"${repeated}" is named twice: a name is one variable or one secret, with one value`)
	const artifact = { artifact: asked.application.artifact }
	const undeclared = (kind: 'variable' | 'secret', names: readonly string[], declared: readonly string[] | undefined) => {
		const name = declared === undefined ? undefined : names.find((candidate) => !declared.includes(candidate))
		if (name !== undefined) fail(400, `application ${kind} "${name}" is not declared by the manifest of ${asked.application.id}`)
	}
	undeclared('variable', variables, c.provider.declaredVariables?.(artifact))
	const declaredSecrets = c.provider.declaredSecrets?.(artifact)
	undeclared('secret', secrets, declaredSecrets)
	const missing = (declaredSecrets ?? []).filter((name) => !secrets.includes(name))
	if (asked.deploy !== undefined && missing.length > 0) {
		fail(400, `the deploy would fail without a value of each declared secret; the request has none for: ${missing.join(', ')}`)
	}
	for (const { name, value } of asked.secrets ?? []) {
		assertUnmanagedName('secret', name)
		assertNoFrameworkReference('secret', value)
	}
}

/** Why the commit cannot be the first deploy, in Control's own words. */
class CommitRefused extends Error {
	override readonly name = 'CommitRefused'
}

/** What the log says of a commit that could not be read: only messages Fabrika wrote, never another error's text. */
function readFailure(cause: unknown): string {
	return cause instanceof CommitRefused || cause instanceof SnapshotRefused || cause instanceof ContractMissing
			|| cause instanceof FrameworkReleaseRefused || cause instanceof AppliedMigrationsChanged || cause instanceof SourceRateLimited
			|| cause instanceof SourceFailure
		? cause.message
		: 'internal'
}

/** The commit as a deploy of the application reads it, for the fields and the source this request registers. */
function readSetupCommit(
	c: RequestActionContext,
	application: SetupInput['application'],
	source: z.infer<typeof newRegistration>['source'],
	commit: string,
): Promise<AccessSnapshot> {
	if (c.commits === undefined) throw new CommitRefused('Control has no source to read the commit from')
	return readCommitSnapshot(
		{ provider: c.provider, commits: c.commits },
		{
			id: application.id,
			repo_url: source.repoUrl,
			worker_dir: application.workerDir ?? null,
			build_cmd: application.buildCmd ?? null,
			config_path: application.configPath ?? null,
		},
		bindingOf(source),
		commit,
		{ settled: [], applied: [] },
	)
}

const bindingOf = (source: z.infer<typeof newRegistration>['source']) =>
	source.githubConnectionId === null || source.githubInstallationId === null
		? source.ownerConnection
		: { connectionId: source.githubConnectionId, installationId: source.githubInstallationId }

/** What the deploy of the commit publishes, and the role each asked grant gives as that commit declares it. */
async function deployBeforeOf(
	c: RequestActionContext,
	input: SetupInput,
	commit: string,
	registration: z.infer<typeof newRegistration>,
): Promise<{ readonly deploy: DeployBefore; readonly roles: AccessMapRoleDto[] }> {
	const { application } = input
	const { source } = registration
	try {
		if (c.commits === undefined) throw new CommitRefused('Control has no source to read the commit from')
		const binding = bindingOf(source)
		// Whatever the protection: a source may answer a commit no branch of the repository holds, a fork's.
		const target = mergeTarget({ trigger_ref: triggerRefInput(application.triggerRef) }, { default_branch: source.defaultBranch })
		const requested = await c.commits.requestedCommit({
			repoUrl: source.repoUrl,
			commitSha: commit,
			...(binding === null ? {} : { sourceBinding: binding }),
			mergedInto: target,
			signal: AbortSignal.timeout(COMMIT_READ_TIMEOUT_MS),
		})
		if (requested.merged !== true) throw new CommitRefused(`the commit is not merged into ${target}`)
		const candidate = await readSetupCommit(c, application, source, commit)
		const refusal = unpublishable(candidate, { protected: registration.starting.protected, servesServices: c.provider.servesServices === true })
		if (refusal !== null) throw new CommitRefused(refusal)
		const changes = [...classifyAccess(EMPTY_SNAPSHOT, candidate).changes]
		if (new TextEncoder().encode(JSON.stringify(changes)).length > MAX_CHANGES_BYTES) throw new CommitRefused('its access is too large for one request')
		return {
			deploy: {
				candidateDigest: snapshotDigest(candidate),
				baselineDigest: snapshotDigest(EMPTY_SNAPSHOT),
				message: requested.message.slice(0, MAX_REQUEST_MESSAGE_CHARS),
				changes,
			},
			roles: rolesOf(grantsOf(input), snapshotAccessMap(candidate), (reason) => new CommitRefused(reason)),
		}
	} catch (cause) {
		// The reason tells what the repository holds, which the requester may not read through Control: the log keeps it.
		console.warn(`setup request of ${application.id}: commit ${commit} could not be read for a deploy (${readFailure(cause)})`)
		fail(
			409,
			`commit ${commit} cannot be the first deploy of ${application.id}: Control could not read it, its contract does not build or does not declare `
				+ 'a role the request gives, or it is not merged into the branch the environment deploys; run `fabrika-check` at that commit and check that it is pushed and merged. '
				+ "Control's log says which",
		)
	}
}

async function setupBeforeOf(c: RequestActionContext, input: SetupInput): Promise<SetupBefore> {
	const registration = await registrationBeforeOf(c, input.application)
	if ('exists' in registration) return registration
	if (input.deploy === undefined) return { ...registration, deploy: null }
	const { deploy, roles } = await deployBeforeOf(c, input, input.deploy.commit, registration)
	if (grantsOf(input).length === 0) return { ...registration, deploy }
	const app = appEnvironmentId(input.application.id, input.application.env)
	return { ...registration, deploy, access: await accessBeforeOf(c, app, grantsOf(input), roles) }
}

const sealedValues = z.array(z.object({ name: z.string(), value: z.string() }))

/** The sealed secrets, or null once their copy is gone. */
async function openValues(c: RequestKindContext, ref: string, requestId: string): Promise<z.infer<typeof sealedValues> | null> {
	const vault = await requireVault(c)
	try {
		return sealedValues.parse(JSON.parse(await vault.getSecretForPurpose(ref, requestSecretPurpose(requestId))))
	} catch (cause) {
		if (cause instanceof VaultSecretNotFoundError) return null
		// Never the error itself: a parse failure quotes the text it read.
		throw new Error('the sealed values cannot be read')
	}
}

/** One step's outcome: what it answered, or why it failed with what it had written by then. */
type StepOutcome = { readonly done: true; readonly runId?: string } | {
	readonly done: false
	readonly error: string
	readonly set?: readonly string[]
}

/** Write the values one by one; the first refusal stops. */
async function writeEach<T extends { readonly name: string }>(values: readonly T[], write: (value: T) => Promise<unknown>): Promise<StepOutcome> {
	const set: string[] = []
	for (const value of values) {
		const outcome = await outcomeOf(async () => {
			await write(value)
			return null
		})
		if (outcome.state === 'failed') return { done: false, error: `${value.name}: ${outcome.error}`, set }
		set.push(value.name)
	}
	return { done: true }
}

async function carryOut(
	c: RequestExecutionContext,
	input: SetupInput,
	execution: RequestExecution,
	before: NewBefore,
	step: StepName,
): Promise<StepOutcome> {
	const { id: appId, env } = input.application
	const registry = registryContext(c, execution)
	switch (step) {
		case 'register': {
			const outcome = await executeRegistration(c, input.application, execution, before)
			return outcome.state === 'executed' ? { done: true } : { done: false, error: outcome.error }
		}
		case 'variables':
			return writeEach(input.variables ?? [], (variable) => {
				execution.lease.assertHeld()
				return putAppVarUseCase(registry, appId, { ...variable, env })
			})
		case 'secrets': {
			if (input.secrets === undefined) return { done: true }
			const values = await openValues(c, input.secrets.ref, execution.requestId)
			if (values === null) return { done: false, error: 'the sealed values are gone, so no secret was set' }
			return writeEach(values, ({ name, value }) => {
				execution.lease.assertHeld()
				return putAppSecretUseCase(c, appId, { name, value, env })
			})
		}
		case 'access': {
			const { access, deploy } = before
			if (access === undefined || deploy === null || input.deploy === undefined) return { done: false, error: 'there is no role to give' }
			let candidate: AccessSnapshot
			try {
				candidate = await readSetupCommit(c, input.application, before.source, input.deploy.commit)
			} catch (cause) {
				return { done: false, error: `the commit could not be read again (${readFailure(cause)})`, set: [] }
			}
			// Checked again although the before-state was: this read, and no other, is what IAM is given.
			if (snapshotDigest(candidate) !== deploy.candidateDigest) return { done: false, error: 'the commit reads differently than when it was approved' }
			const app = appEnvironmentId(appId, env)
			// The steps before took their time, and nothing holds IAM's people still meanwhile. Before the schema,
			// whose write may itself take an action from a grant.
			const now = await accessBeforeOf(c, app, grantsOf(input), access.map(({ role }) => role))
			if (canonicalJson(now) !== canonicalJson(access)) {
				return { done: false, error: 'what IAM holds of the people changed since it was approved, so nobody gained a role', set: [] }
			}
			const refused = await writeFirstSchema(c, execution, { appId, env }, candidate)
			if (refused !== null) return { done: false, error: refused, set: [] }
			return writeEach(grantsOf(input).map((grant, index) => ({ name: grantName(grant), grant, bound: access[index] })), async ({ grant, bound }) => {
				if (bound === undefined) fail(409, 'the grant has no before-state')
				await giveRole(c, execution, app, grant, bound)
			})
		}
		case 'deploy': {
			const { deploy } = input
			const appEnv = await c.repositories.registry.getAppEnv(appId, env)
			const app = await c.repositories.registry.getApp(appId)
			const row = await c.repositories.approvalRequests.get(execution.requestId)
			const approver = c.auth.principal
			if (
				deploy === undefined || before.deploy === null || app === null || appEnv === null || row === null || approver === null || c.queue === undefined
			) {
				return { done: false, error: 'there is nothing to deploy to' }
			}
			// An application's own fields change without the lease; the run is held to the digest of the rows compared here.
			if (!(await isRegisteredAs(c, input.application, before, app, appEnv))) {
				return { done: false, error: 'the registration is no longer the one this request made' }
			}
			const { candidateDigest, baselineDigest, message } = before.deploy
			const queue = c.queue
			const outcome = await outcomeOf(async () =>
				(await createManualRun(
					{ repositories: c.repositories, queue, auth: c.auth, admission: c.admission, ...(c.commits === undefined ? {} : { commits: c.commits }) },
					{
						appEnv,
						ref: deploy.commit,
						commitSha: deploy.commit,
						prepared: {
							id: execution.operationId,
							request: {
								principal: { id: row.requester_id, type: row.requester_type, label: row.requester_label },
								credential: row.requester_credential,
								...(row.requester_client_id === null ? {} : { clientId: row.requester_client_id }),
								commitMessage: message,
							},
							approval: {
								principalId: approver.id,
								label: approver.label,
								approvedAt: Math.floor(Date.now() / 1000),
								candidateDigest,
								baselineDigest,
								deployedWith: deployedWith(app, appEnv),
								...(row.decided_step_up_credential_id === null || row.decided_step_up_at === null
									? {}
									: { stepUp: { credentialId: row.decided_step_up_credential_id, at: row.decided_step_up_at } }),
							},
						},
					},
				)).id
			)
			return outcome.state === 'executed' ? { done: true, runId: execution.operationId } : { done: false, error: outcome.error }
		}
	}
}

/** Walk the steps in order until one is not done; `reached` answers one, or null where its outcome cannot be told yet. */
async function walk(
	input: SetupInput,
	reached: (step: StepName) => Promise<StepOutcome | null>,
): Promise<RequestOutcome | { readonly state: 'unknown' }> {
	const steps: SetupResult['steps'] = []
	let failed: { readonly step: StepName; readonly error: string } | null = null
	let runId: string | undefined
	for (const step of stepsOf(input)) {
		if (failed !== null) {
			steps.push({ step, outcome: 'not-started' })
			continue
		}
		const outcome = await reached(step)
		if (outcome === null) return { state: 'unknown' }
		if (outcome.done) {
			steps.push({ step, outcome: 'done' })
			if (outcome.runId !== undefined) runId = outcome.runId
			continue
		}
		failed = { step, error: outcome.error }
		steps.push({ step, outcome: 'failed', ...(outcome.set === undefined ? {} : { set: [...outcome.set] }) })
	}
	const result: JsonValue = {
		steps: steps.map(({ step, outcome, set }) => ({ step, outcome, ...(set === undefined ? {} : { set }) })),
		...(runId === undefined ? {} : { runId }),
	}
	if (failed === null) return { state: 'executed', result }
	const rest = failed.step === 'register'
		? 'Nothing else was done.'
		: 'What was done before it stays; ask for the rest one by one.'
	return { state: 'failed', error: `${STEP_FAILED[failed.step]}: ${failed.error}. ${rest}`, result }
}

const STEP_FAILED: Readonly<Record<StepName, string>> = {
	register: 'the registration failed',
	variables: 'setting the variables failed',
	secrets: 'setting the secrets failed',
	access: 'giving people their roles failed',
	deploy: 'the deploy was not started',
}

/** What an interrupted execution left of one step, read from what it writes; nothing is written again. */
async function observe(
	c: RequestKindContext,
	input: SetupInput,
	execution: RequestExecution,
	before: NewBefore,
	step: StepName,
): Promise<StepOutcome | null> {
	const { id: appId, env } = input.application
	const split = (names: readonly string[], set: readonly string[]): StepOutcome =>
		set.length === names.length ? { done: true } : { done: false, error: 'Control stopped before every value was set', set }
	switch (step) {
		case 'register': {
			const outcome = await followRegistration(c, input.application, before)
			return outcome.state === 'unknown' ? null : outcome.state === 'executed' ? { done: true } : { done: false, error: outcome.error }
		}
		case 'variables': {
			const rows = (await c.repositories.registry.listAppVars(appId)).filter((row) => row.env === env)
			const variables = input.variables ?? []
			const set = variables.filter(({ name, value }) => rows.some((row) => row.name === name && row.value === value))
			return split(variables.map(({ name }) => name), set.map(({ name }) => name))
		}
		case 'secrets': {
			if (input.secrets === undefined) return { done: true }
			// The sealed copy is deleted only once the request is closed, so a lost one leaves nothing to compare.
			const values = await openValues(c, input.secrets.ref, execution.requestId)
			if (values === null) return null
			const set: string[] = []
			for (const secret of values) if (await holdsNewSecret(c, { appId, env, ...secret })) set.push(secret.name)
			return split(values.map(({ name }) => name), set)
		}
		case 'access': {
			if (before.access === undefined) return { done: false, error: 'there is no role to give' }
			// Without the schema nothing was given, whatever a person held at an earlier application of this name.
			if ((await c.repositories.registry.getAppEnv(appId, env))?.iam_digest == null) {
				return { done: false, error: 'Control stopped before it gave anyone a role', set: [] }
			}
			const given = await givenRoles(c, execution.requestId, appEnvironmentId(appId, env), grantsOf(input), before.access)
			return given === null ? null : split(grantsOf(input).map(grantName), given)
		}
		case 'deploy': {
			const run = await c.repositories.runs.getRun(execution.operationId)
			if (run === null) return { done: false, error: 'Control stopped before it' }
			if (run.started_at !== null) return { done: true, runId: run.id }
			// Recorded, and perhaps never queued: it starts, or the sweep of stale runs fails it.
			return run.status === 'pending' ? null : { done: false, error: `its run ${run.id} ended before it started` }
		}
	}
}

const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`

function describeSteps(input: SetupInput, before: SetupBefore | null, result: SetupResult | null): ApprovalRequestStep[] {
	const { application } = input
	const where = `${application.id}@${application.env}`
	const known = before === null || 'exists' in before ? null : before
	const full = known !== null
	return stepsOf(input).map((step): ApprovalRequestStep => {
		const reported = result?.steps.find((item) => item.step === step)
		const outcome = reported === undefined ? {} : { outcome: reported.outcome }
		const set = reported?.set === undefined ? [] : [{
			label: 'Set before it failed',
			value: reported.set.length === 0 ? ownText('none') : agentText(reported.set.join(', ')),
		}]
		switch (step) {
			case 'register':
				return {
					summary: [ownText(`Register the application ${application.id} with its environment ${application.env}`)],
					facts: registrationFacts(
						application,
						before,
						(starting) =>
							'Control registers the application and the environment, sets its approval gates in IAM, and the provider creates its services. '
							+ `The steps below follow under this one approval. ${afterCreation(starting)}`,
					),
					...outcome,
				}
			case 'variables': {
				const variables = input.variables ?? []
				return {
					summary: [ownText(`Set ${count(variables.length, 'variable')} of ${where}`)],
					facts: [
						...variables.map(({ name, value, notSecret }) => ({
							label: notSecret === true ? 'Variable, which the agent says is no credential' : 'Variable',
							value: agentText(full ? `${name} = ${value}` : `${name}, ${count([...value].length, 'character')}`),
						})),
						...set,
					],
					...outcome,
				}
			}
			case 'secrets': {
				const secrets = input.secrets?.values ?? []
				return {
					summary: [ownText(`Set ${count(secrets.length, 'secret')} of ${where}`)],
					facts: [
						...secrets.map(({ name, length, fingerprint }) => ({
							label: 'Secret',
							value: agentText(`${name}, ${count(length, 'character')}${full ? `, fingerprint ${fingerprint}` : ''}`),
						})),
						...set,
					],
					...outcome,
				}
			}
			case 'access': {
				const grants = grantsOf(input)
				const access = known?.access ?? null
				return {
					summary: [ownText(`Give ${peopleIn(grants) === 1 ? '1 person' : `${peopleIn(grants)} people`} a role at ${where}`)],
					...(access === null
						? {}
						: { warnings: accessProblems(grants, access).map((problem) => agentText(`${problem}. Approved as it is, nothing is done`)) }),
					facts: [
						...accessFacts(grants, access, where),
						{
							label: 'On approval',
							value: ownText(
								'IAM learns the roles of this commit and gives them as you, before the application runs. If its deploy fails, the roles stay and reach '
									+ 'nothing until a deploy succeeds',
							),
						},
						...set,
					],
					...outcome,
				}
			}
			case 'deploy': {
				const commit = input.deploy?.commit ?? ''
				const deploy = known?.deploy ?? null
				return {
					summary: [ownText(`Deploy commit ${commit.slice(0, 12)} to ${where}`)],
					facts: [
						{ label: 'Commit', value: ownText(commit) },
						...(deploy === null ? [] : [{ label: 'Its message', value: agentText(deploy.message) }]),
						{
							label: 'Who gains access',
							value: ownText(
								`${
									grantsOf(input).length === 0 ? 'this request gives no role to anyone' : 'the addresses above, with the roles named there'
								}. The lines below say `
									+ `what each role may do once a person holds it; a person who held one of them at ${where} in an earlier application of this name holds `
									+ 'it again',
							),
						},
						...(deploy === null || !deploy.changes.some((change) => changeCategories(change).includes('public')) ? [] : [{
							label: 'Open to anyone',
							value: ownText('the application answers somebody who is not signed in; the lines below name where'),
						}]),
						{
							label: 'What you approve',
							value: ownText(approvedByDeploy(known)),
						},
					],
					...(deploy === null ? {} : { access: deploy.changes }),
					...outcome,
					...(full && result?.runId !== undefined ? { runId: result.runId } : {}),
				}
			}
		}
	})
}

/** What confirming the deploy step covers, and when its run would still ask: only a protected environment holds a run back. */
function approvedByDeploy(known: z.infer<typeof newRegistration> | null): string {
	if (known === null) return 'this commit and the access it publishes, which a person who may carry the request out sees here'
	return known.starting.protected === 1
		? 'this commit and the access below. The deploy waits for another approval if the commit reads differently when it publishes, and fails if the '
			+ 'registration or the protection changed by then, unless a person took the protection off'
		: 'this commit and the access below. The environment is not protected, so no deploy waits for an approval: this one publishes what the commit '
			+ 'reads as when it deploys, built as the application is registered by then, and so does every later one'
}

function describeMissing(input: SetupInput, before: SetupBefore | null): ApprovalRequestStep['facts'] {
	if (before === null || 'exists' in before) return []
	const given = (input.secrets?.values ?? []).map(({ name }) => name)
	if (before.secrets === null) {
		return input.deploy === undefined ? [] : [{
			label: 'Secrets',
			value: ownText('the provider does not say which the commit declares; one without a value fails the deploy'),
		}]
	}
	const missing = before.secrets.filter((name) => !given.includes(name))
	return missing.length === 0 ? [] : [{ label: 'Secrets still without a value', value: agentText(missing.join(', ')) }]
}

/** Every category that judges it: what it writes, and each line its deploy publishes, counted as if none were let through. */
function categoriesOfSetup(input: SetupInput, before: SetupBefore): readonly PolicyCategory[] {
	const lines: readonly AccessChangeDto[] = 'exists' in before || before.deploy === null ? [] : before.deploy.changes
	return [
		...new Set<PolicyCategory>([
			'registry',
			...(input.variables === undefined || input.variables.length === 0 ? [] : ['variables' as const]),
			...(input.secrets === undefined ? [] : ['secrets' as const]),
			...(grantsOf(input).length === 0 ? [] : ['agent-grants' as const]),
			...(input.deploy === undefined ? [] : ['deploy-request' as const]),
			...lines.flatMap(changeCategories),
		]),
	]
}

export const setupAppKind = requestKind<SetupInput, SetupBefore, SetupAsked>({
	kind: 'setup',
	category: 'registry',
	input: setupInput,
	before: setupBefore,
	coordinates: ({ application }) => ({ appId: application.id, env: application.env }),
	requesterAction: CONTROL_ACTIONS.ACCESS_REQUEST,
	requesterAt: 'app',
	// What each step's own use case asks of its caller, whichever of them the request holds.
	carriedOutBy: [
		{ action: CONTROL_ACTIONS.APP_MANAGE, at: 'global' },
		{ action: CONTROL_ACTIONS.SECRET_MANAGE, at: 'app' },
		{ action: CONTROL_ACTIONS.DEPLOY_TRIGGER, at: 'app' },
	],
	createsEnvironment: true,
	createsApplication: true,
	categories: categoriesOfSetup,
	// Whom IAM knows and what they hold is its administrators' to read, whatever Control lets the reader do.
	shownToApprover: true,
	refuseApprover: (approver, input) =>
		grantsOf(input).length === 0 ? null : refuseNonAdministrator(approver, appEnvironmentId(input.application.id, input.application.env)),
	asked: {
		schema: setupAsked,
		coordinates: ({ application }) => ({ appId: application.id, env: application.env }),
		hold: async (c, asked, requestId, requester) => {
			const secrets = asked.secrets ?? []
			if ((asked.variables ?? []).length === 0 && secrets.length === 0 && asked.deploy === undefined && grantsOf(asked).length === 0) {
				fail(400, 'a request of a registration alone is `register`; this one sets a variable or a secret too, or deploys a commit')
			}
			if (grantsOf(asked).length > 0) {
				if (asked.deploy === undefined) fail(400, 'a role comes from the contract of a commit: name the one to deploy too')
				assertFirstGrants(c, grantsOf(asked))
			}
			await admitRegistration(c, asked.application, requester)
			assertValues(c, asked)
			if (grantsOf(asked).length > 0) {
				const { id, env } = asked.application
				// The approver's grant would wait in IAM for a second administrator, and the deploy would not wait for them.
				if (grantsWait(await c.repositories.registry.getStartingProtection(id, env))) {
					fail(409, `the grants of ${id}@${env} wait for a second administrator (grants: person), so one request cannot give a role; ask without it`)
				}
			}
			if (secrets.length > 0) requireFollowableNewSecrets(c, `${asked.application.id}@${asked.application.env}`)
			for (const variable of asked.variables ?? []) {
				await assertAppVarWritable(c, asked.application.id, { ...variable, env: asked.application.env })
			}
			if (asked.deploy !== undefined && (c.queue === undefined || c.commits === undefined)) {
				fail(503, 'this Control cannot start a deploy from a request')
			}
			const { application, variables, grants, deploy } = asked
			const rest = {
				application,
				...(variables === undefined ? {} : { variables }),
				...(grants === undefined ? {} : { grants }),
				...(deploy === undefined ? {} : { deploy }),
			}
			if (secrets.length === 0) return { input: rest }
			const vault = await requireVault(c)
			const purpose = requestSecretPurpose(requestId)
			const ref = await vault.putSecret(purpose.scope, purpose.label, JSON.stringify(secrets))
			return {
				input: {
					...rest,
					secrets: {
						ref,
						values: secrets.map(({ name, value }) => ({ name, length: [...value].length, fingerprint: secretFingerprint(value) })),
					},
				},
			}
		},
	},
	captureBefore: setupBeforeOf,
	execute: async (c, input, execution, before) => {
		if ('exists' in before) return { state: 'failed', error: 'an app with this id already exists' }
		const problems = accessProblems(grantsOf(input), before.access ?? [])
		if (problems.length > 0) {
			const steps = stepsOf(input).map((step) => ({ step, outcome: step === 'access' ? 'failed' : 'not-started' }))
			return { state: 'failed', error: `nothing was done: ${problems.join('; ')}`, result: { steps } }
		}
		const outcome = await walk(input, (step) => {
			execution.lease.assertHeld()
			return carryOut(c, input, execution, before, step)
		})
		if (outcome.state === 'unknown') throw new Error('a step of the setup reported no outcome')
		return outcome
	},
	follow: async (c, input, execution, before) => {
		if ('exists' in before) return { state: 'failed', error: 'an app with this id already exists' }
		// The run is recorded only once every step before it is done, and what those wrote may have changed since.
		const deployed = input.deploy !== undefined && (await c.repositories.runs.getRun(execution.operationId)) !== null
		return walk(input, (step) => deployed && step !== 'deploy' ? Promise.resolve({ done: true }) : observe(c, input, execution, before, step))
	},
	discard: async (c, input) => {
		if (input.secrets === undefined) return
		await (await requireVault(c)).delete(input.secrets.ref)
	},
	raw: ({ application }) => environmentRaw(application),
	describe: (input, before, result) => {
		const { application } = input
		const does = [
			...(input.variables === undefined || input.variables.length === 0 ? [] : [count(input.variables.length, 'variable')]),
			...(input.secrets === undefined ? [] : [count(input.secrets.values.length, 'secret')]),
		]
		const read = setupResult.safeParse(result)
		return {
			summary: [
				ownText(
					`Set up the new application ${application.id} with its environment ${application.env}: register it${
						does.length === 0 ? '' : `, set ${does.join(' and ')}`
					}${grantsOf(input).length === 0 ? '' : ', give people their roles'}${input.deploy === undefined ? '' : ', and deploy its first version'}`,
				),
			],
			facts: [
				{
					label: 'On approval',
					value: ownText('the steps run in this order, as you. One that fails stops the rest, and what was done before it stays'),
				},
				...describeMissing(input, before),
			],
			steps: describeSteps(input, before, read.success ? read.data : null),
		}
	},
})
