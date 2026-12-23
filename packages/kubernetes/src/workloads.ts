// What a deploy does with the objects `objects.ts` renders (ADR-0101): apply them, read a Deployment's rollout and a
// Job's outcome, and revert a failed rollout. Each call goes through the client; none waits, so the caller's loop owns
// every deadline and every retry (ADR-0044).
//
// A rollout is read as `kubectl rollout status` reads one: not yet observed (`observedGeneration` behind
// `generation`), failed (the `Progressing` condition's reason `ProgressDeadlineExceeded`), still moving (fewer updated,
// more total or fewer available replicas than wanted), or complete. Kubernetes never rolls back by itself, so a revert
// is ours, as `kubectl rollout undo` does it: the pod template of the ReplicaSet that carries the revision goes back
// into the Deployment by an apply under Fabrika's field manager, with the `resourceVersion` it was read at, so a write
// in between is refused, never overwritten.
//
// UNVERIFIED: the status fields, the conditions and their reasons, the revision annotation and the ReplicaSets'
// owner references follow the Kubernetes API reference and kubectl's sources; none was checked against GKE.

import { z } from 'zod'
import type { ServiceAccountName } from './access'
import { isAlreadyExists, isNotFound, type KubernetesAddress, type KubernetesClient, KubernetesError } from './client'
import { canonicalJson } from './json'
import { KUBERNETES_NAME } from './names'

/** The annotation in which the Deployment controller numbers a Deployment's and a ReplicaSet's revision. */
export const REVISION_ANNOTATION = 'deployment.kubernetes.io/revision'
/** The annotation in which the controller keeps a ReplicaSet's earlier revisions after a rollback renumbered it. */
const REVISION_HISTORY_ANNOTATION = 'deployment.kubernetes.io/revision-history'
/** The label the controller adds to a ReplicaSet's template, which a revert removes again. */
const POD_TEMPLATE_HASH = 'pod-template-hash'
const REVISION = /^[1-9][0-9]{0,9}$/

/** Where a namespace is. */
export function namespaceAddress(name?: string): KubernetesAddress {
	return { group: '', version: 'v1', resource: 'namespaces', ...(name === undefined ? {} : { name }) }
}
/** Where a namespaced object of one kind is. */
export function deploymentAddress(namespace: string, name?: string): KubernetesAddress {
	return { group: 'apps', version: 'v1', resource: 'deployments', namespace, ...(name === undefined ? {} : { name }) }
}
export function replicaSetAddress(namespace: string): KubernetesAddress {
	return { group: 'apps', version: 'v1', resource: 'replicasets', namespace }
}
export function jobAddress(namespace: string, name?: string): KubernetesAddress {
	return { group: 'batch', version: 'v1', resource: 'jobs', namespace, ...(name === undefined ? {} : { name }) }
}
export function cronJobAddress(namespace: string, name: string): KubernetesAddress {
	return { group: 'batch', version: 'v1', resource: 'cronjobs', namespace, name }
}
export function secretAddress(namespace: string, name?: string): KubernetesAddress {
	return { group: '', version: 'v1', resource: 'secrets', namespace, ...(name === undefined ? {} : { name }) }
}
export function serviceAddress(namespace: string, name?: string): KubernetesAddress {
	return { group: '', version: 'v1', resource: 'services', namespace, ...(name === undefined ? {} : { name }) }
}
export function networkPolicyAddress(namespace: string, name?: string): KubernetesAddress {
	return { group: 'networking.k8s.io', version: 'v1', resource: 'networkpolicies', namespace, ...(name === undefined ? {} : { name }) }
}
export function httpRouteAddress(namespace: string, name?: string): KubernetesAddress {
	return { group: 'gateway.networking.k8s.io', version: 'v1', resource: 'httproutes', namespace, ...(name === undefined ? {} : { name }) }
}
export function gatewayAddress(namespace: string, name: string): KubernetesAddress {
	return { group: 'gateway.networking.k8s.io', version: 'v1', resource: 'gateways', namespace, name }
}

const condition = z.object({ type: z.string(), status: z.string(), reason: z.string().optional() }).passthrough()
const labelMap = z.record(z.string())

/** What an apply answers, as far as a deploy reads it. */
const appliedSchema = z.object({
	metadata: z.object({ name: z.string(), generation: z.number().int().optional(), resourceVersion: z.string() }).passthrough(),
}).passthrough()

/** A pod template as a deploy reads it, a Deployment's or a ReplicaSet's; the fields it does not read are kept. */
const podTemplateSchema = z.object({
	metadata: z.object({ labels: labelMap.optional(), annotations: labelMap.optional() }).passthrough().optional(),
	spec: z.object({
		containers: z.array(
			z.object({ env: z.array(z.object({ name: z.string(), value: z.string().optional() }).passthrough()).optional() }).passthrough(),
		).optional(),
	}).passthrough().optional(),
}).passthrough()
type PodTemplate = z.infer<typeof podTemplateSchema>

const deploymentSchema = z.object({
	metadata: z.object({
		name: z.string(),
		uid: z.string(),
		generation: z.number().int().min(1),
		resourceVersion: z.string(),
		labels: labelMap.optional(),
		annotations: labelMap.optional(),
	}).passthrough(),
	spec: z.object({
		replicas: z.number().int().min(0).optional(),
		selector: z.object({ matchLabels: labelMap }).passthrough(),
		template: podTemplateSchema,
	}).passthrough(),
	status: z.object({
		observedGeneration: z.number().int().optional(),
		replicas: z.number().int().optional(),
		updatedReplicas: z.number().int().optional(),
		availableReplicas: z.number().int().optional(),
		conditions: z.array(condition).optional(),
	}).passthrough().optional(),
}).passthrough()

/** A Deployment as a deploy reads it; the fields it does not read are kept, for the `spec` the revert applies. */
export type Deployment = z.infer<typeof deploymentSchema>

const replicaSetList = z.object({
	items: z.array(
		z.object({
			metadata: z.object({
				annotations: labelMap.optional(),
				ownerReferences: z.array(z.object({ uid: z.string(), controller: z.boolean().optional() }).passthrough()).optional(),
			}).passthrough(),
			spec: z.object({ template: podTemplateSchema }).passthrough(),
			status: z.object({ availableReplicas: z.number().int().optional() }).passthrough().optional(),
		}).passthrough(),
	),
}).passthrough()

const jobSchema = z.object({
	metadata: z.object({ name: z.string(), labels: labelMap.optional() }).passthrough(),
	status: z.object({ conditions: z.array(condition).optional() }).passthrough().optional(),
}).passthrough()

/** A Job as a deploy reads it. */
export type Job = z.infer<typeof jobSchema>

/** What an applied object is at now. */
export interface Applied {
	readonly generation: number | undefined
	readonly resourceVersion: string
}

/** Applies `object` at `address` (server-side, under Fabrika's field manager): created when absent, converged else. */
export async function applyObject(
	client: KubernetesClient,
	operation: string,
	address: KubernetesAddress,
	object: Readonly<Record<string, unknown>>,
	signal?: AbortSignal,
): Promise<Applied> {
	const { value } = await client.call(operation, { method: 'PATCH', address, body: object }, appliedSchema, signal)
	return { generation: value.metadata.generation, resourceVersion: value.metadata.resourceVersion }
}

/**
 * Creates `object` in the collection at `address`; `'exists'` when an object of its name is there already, which a
 * caller that derives the name from its run reads as its own earlier create.
 */
export async function createObject(
	client: KubernetesClient,
	operation: string,
	address: KubernetesAddress,
	object: Readonly<Record<string, unknown>>,
	signal?: AbortSignal,
): Promise<'created' | 'exists'> {
	try {
		await client.call(operation, { method: 'POST', address, body: object }, appliedSchema, signal)
		return 'created'
	} catch (error) {
		if (isAlreadyExists(error)) return 'exists'
		throw error
	}
}

/**
 * What the server would answer `account` to a create of `object`, storing nothing: `taken`, `forbidden` when the account
 * has no right to it (or the caller none to ask as the account, which reads the same), or `refused` when it is not valid
 * or an admission policy denies it, which read alike. So a caller that asks about a policy sends an object that is valid
 * but for the policy.
 */
export async function tryCreateAs(
	client: KubernetesClient,
	operation: string,
	account: ServiceAccountName,
	address: KubernetesAddress,
	object: Readonly<Record<string, unknown>>,
	signal?: AbortSignal,
): Promise<'taken' | 'forbidden' | 'refused'> {
	try {
		await client.call(operation, { method: 'POST', address, body: object, dryRunAs: account }, z.unknown(), signal)
		return 'taken'
	} catch (error) {
		// The name is looked up after the admission let the object through.
		if (isAlreadyExists(error)) return 'taken'
		if (error instanceof KubernetesError && error.status === 403) return 'forbidden'
		if (error instanceof KubernetesError && error.status === 422) return 'refused'
		throw error
	}
}

/** What tells an object and whose it is. The server is asked for the metadata alone, so a Secret's data never comes back. */
export interface ObjectIdentity {
	readonly name: string
	readonly uid: string
	readonly labels: Readonly<Record<string, string>>
	/** The object is being deleted: it is still there until what holds it back (a namespace's objects) is gone. */
	readonly deleting?: true
}

const identitySchema = z.object({
	metadata: z.object({ name: z.string(), uid: z.string(), labels: labelMap.optional(), deletionTimestamp: z.string().optional() }),
})

function identityOf({ metadata }: z.infer<typeof identitySchema>): ObjectIdentity {
	const identity = { name: metadata.name, uid: metadata.uid, labels: metadata.labels ?? {} }
	return metadata.deletionTimestamp === undefined ? identity : { ...identity, deleting: true }
}

/** The identity of the object at `address`, or `null` when there is none. */
export async function readIdentity(
	client: KubernetesClient,
	operation: string,
	address: KubernetesAddress,
	signal?: AbortSignal,
): Promise<ObjectIdentity | null> {
	try {
		return identityOf((await client.call(operation, { method: 'GET', address, metadataOnly: true }, identitySchema, signal)).value)
	} catch (error) {
		if (isNotFound(error)) return null
		throw error
	}
}

/** The identities of the objects in the collection at `address` that carry all of `labels`. */
export async function listIdentities(
	client: KubernetesClient,
	operation: string,
	address: KubernetesAddress,
	labels: Readonly<Record<string, string>>,
	signal?: AbortSignal,
): Promise<readonly ObjectIdentity[]> {
	const request = { method: 'GET', address, query: [['labelSelector', selectorOf(labels)]], metadataOnly: true } as const
	const { value } = await client.call(operation, request, z.object({ items: z.array(identitySchema) }), signal)
	return value.items.map(identityOf)
}

const policySchema = z.object({
	spec: z.object({
		podSelector: z.object({ matchLabels: labelMap.optional(), matchExpressions: z.array(z.unknown()).optional() }).strict(),
		policyTypes: z.array(z.string()).optional(),
		ingress: z.array(z.unknown()).optional(),
	}).passthrough(),
}).passthrough()

/**
 * Whether the policy `name` is there and denies all ingress to every pod of the namespace (`denyIngressPolicy`): it
 * selects every pod, is about ingress, and has no rule that admits any. One edited to admit something is not.
 */
export async function deniesAllIngress(client: KubernetesClient, namespace: string, name: string, signal?: AbortSignal): Promise<boolean> {
	try {
		const address = networkPolicyAddress(namespace, name)
		const { spec } = (await client.call('NetworkPolicies.Get', { method: 'GET', address }, policySchema, signal)).value
		const { matchLabels = {}, matchExpressions = [] } = spec.podSelector
		const everyPod = Object.keys(matchLabels).length === 0 && matchExpressions.length === 0
		return everyPod && (spec.policyTypes ?? []).includes('Ingress') && (spec.ingress ?? []).length === 0
	} catch (error) {
		if (isNotFound(error)) return false
		throw error
	}
}

/** Deletes the object at `address` and, in the background, what it owns (a Job's pods); `false` when it was absent. */
export async function deleteObject(client: KubernetesClient, operation: string, address: KubernetesAddress, signal?: AbortSignal): Promise<boolean> {
	try {
		await client.call(operation, { method: 'DELETE', address, query: [['propagationPolicy', 'Background']] }, z.unknown(), signal)
		return true
	} catch (error) {
		if (isNotFound(error)) return false
		throw error
	}
}

/** The Deployment, or `null` when there is none. */
export async function readDeployment(client: KubernetesClient, namespace: string, name: string, signal?: AbortSignal): Promise<Deployment | null> {
	try {
		return (await client.call('Deployments.Get', { method: 'GET', address: deploymentAddress(namespace, name) }, deploymentSchema, signal)).value
	} catch (error) {
		if (isNotFound(error)) return null
		throw error
	}
}

/** The Deployment's current revision, as its controller numbered it; `undefined` before the controller saw it. */
export function deploymentRevision(deployment: Deployment): string | undefined {
	const revision = deployment.metadata.annotations?.[REVISION_ANNOTATION]
	return revision !== undefined && REVISION.test(revision) ? revision : undefined
}

/** One of the pod template's annotations: what a deploy marks its template with, to tell its own rollout. */
export function templateAnnotation(deployment: Deployment, key: string): string | undefined {
	return deployment.spec.template.metadata?.annotations?.[key]
}

/** Where a rollout is. */
export type RolloutState = 'progressing' | 'complete' | 'failed'

/** The rollout of the Deployment's current generation, read as `kubectl rollout status` reads it. */
export function rolloutState(deployment: Deployment): RolloutState {
	const status = deployment.status
	if (status === undefined || (status.observedGeneration ?? 0) < deployment.metadata.generation) return 'progressing'
	const progressing = status.conditions?.find((entry) => entry.type === 'Progressing')
	if (progressing?.reason === 'ProgressDeadlineExceeded') return 'failed'
	const wanted = deployment.spec.replicas ?? 1
	const updated = status.updatedReplicas ?? 0
	if (updated < wanted) return 'progressing'
	if ((status.replicas ?? 0) > updated) return 'progressing'
	if ((status.availableReplicas ?? 0) < updated) return 'progressing'
	return 'complete'
}

/** A label selector of equalities, from labels `objects.ts` checked: no `,` or `=` can be in a key or a value. */
function selectorOf(labels: Readonly<Record<string, string>>): string {
	return Object.entries(labels).map(([key, value]) => `${key}=${value}`).join(',')
}

/**
 * Whether a ReplicaSet's annotations carry `revision`: as its number, or in its history, where the controller keeps the
 * numbers a ReplicaSet had before a rollback took it back under the next one.
 */
function carriesRevision(annotations: Readonly<Record<string, string>> | undefined, revision: string): boolean {
	if (annotations?.[REVISION_ANNOTATION] === revision) return true
	return (annotations?.[REVISION_HISTORY_ANNOTATION] ?? '').split(',').includes(revision)
}

/** The ReplicaSets the Deployment controls: one for each version Kubernetes keeps, the current one included. */
async function ownedReplicaSets(client: KubernetesClient, namespace: string, deployment: Deployment, signal?: AbortSignal) {
	const { value } = await client.call(
		'ReplicaSets.List',
		{ method: 'GET', address: replicaSetAddress(namespace), query: [['labelSelector', selectorOf(deployment.spec.selector.matchLabels)]] },
		replicaSetList,
		signal,
	)
	return value.items.filter((item) =>
		item.metadata.ownerReferences?.some((owner) => owner.uid === deployment.metadata.uid && owner.controller === true)
	)
}

/** The number a ReplicaSet was first made under: the least of its revision and those its history keeps. */
function firstRevision(annotations: Readonly<Record<string, string>> | undefined): number {
	const numbers = [annotations?.[REVISION_ANNOTATION] ?? '', ...(annotations?.[REVISION_HISTORY_ANNOTATION] ?? '').split(',')]
	return Math.min(...numbers.filter((entry) => REVISION.test(entry)).map(Number))
}

/**
 * The revision that serves now, which a deploy goes back to when its own fails; `undefined` when none does.
 *
 * It is the Deployment's own once its rollout completed, even while a pod of it is lost for a moment: the controller
 * keeps the `Progressing` condition's reason `NewReplicaSetAvailable` from then on. While it has not completed (it failed,
 * or was given up still moving) it is the first made of the versions that have an available pod. A rollout that completes
 * scales every other version to none, so a version with pods beside an earlier one's never completed. "First made" goes by
 * the earliest number, since a revert gives the version it brings back a new one.
 *
 * UNVERIFIED: the condition's reason follows the Deployment controller's sources.
 */
export async function servingRevision(
	client: KubernetesClient,
	namespace: string,
	deployment: Deployment,
	signal?: AbortSignal,
): Promise<string | undefined> {
	const { status } = deployment
	const observed = (status?.observedGeneration ?? 0) >= deployment.metadata.generation
	const onlyVersion = (status?.replicas ?? 0) <= (status?.updatedReplicas ?? 0)
	const reason = status?.conditions?.find((entry) => entry.type === 'Progressing')?.reason
	const completed = observed && onlyVersion && reason === 'NewReplicaSetAvailable'
	if (completed || rolloutState(deployment) === 'complete') return deploymentRevision(deployment)
	const serving = (await ownedReplicaSets(client, namespace, deployment, signal))
		.filter((item) => (item.status?.availableReplicas ?? 0) > 0 && REVISION.test(item.metadata.annotations?.[REVISION_ANNOTATION] ?? ''))
		.sort((a, b) => firstRevision(a.metadata.annotations) - firstRevision(b.metadata.annotations))
	return serving[0]?.metadata.annotations?.[REVISION_ANNOTATION]
}

/**
 * Whether a kept version of the Deployment has `annotation` with `value` on its pod template: the controller made a
 * ReplicaSet of it, so the write that carried it landed, whatever the Deployment's template says now.
 */
export async function hasKeptVersion(
	client: KubernetesClient,
	namespace: string,
	deployment: Deployment,
	annotation: string,
	value: string,
	signal?: AbortSignal,
): Promise<boolean> {
	const kept = await ownedReplicaSets(client, namespace, deployment, signal)
	return kept.some((item) => item.spec.template.metadata?.annotations?.[annotation] === value)
}

/**
 * Which of `names` no kept version of the Deployment mentions: neither its own template nor a ReplicaSet's a revert could
 * bring back. A name counts as mentioned wherever a template holds it as a whole value, so a reference of any kind (a
 * variable's, a volume's) keeps its object. Without a Deployment none is mentioned.
 */
export async function unmentionedNames(
	client: KubernetesClient,
	namespace: string,
	deployment: string,
	names: readonly string[],
	signal?: AbortSignal,
): Promise<readonly string[]> {
	const current = await readDeployment(client, namespace, deployment, signal)
	if (current === null) return names
	const kept = await ownedReplicaSets(client, namespace, current, signal)
	const templates = [current.spec.template, ...kept.map((item) => item.spec.template)].map((template) => JSON.stringify(template))
	return names.filter((name) => !templates.some((template) => template.includes(JSON.stringify(name))))
}

/** The plain value the template's containers give `variable`; `undefined` where none does. */
function plainValue(template: PodTemplate, variable: string): string | undefined {
	return template.spec?.containers?.flatMap(({ env }) => env ?? []).find(({ name, value }) => name === variable && value !== undefined)?.value
}

/** The template with `value` wherever it gives `variable` a plain one. */
function withPlainValue(template: PodTemplate, variable: string, value: string): PodTemplate {
	const { spec } = template
	if (spec?.containers === undefined) return template
	const containers = spec.containers.map((container) =>
		container.env === undefined
			? container
			: { ...container, env: container.env.map((entry) => (entry.name === variable && entry.value !== undefined ? { ...entry, value } : entry)) }
	)
	return { ...template, spec: { ...spec, containers } }
}

/**
 * The highest plain value, compared as text, that the Deployment's template or a version it keeps gives `variable`;
 * `undefined` where none does.
 */
export async function highestPlainValue(
	client: KubernetesClient,
	namespace: string,
	deployment: Deployment,
	variable: string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	return highestOf(deployment, await ownedReplicaSets(client, namespace, deployment, signal), variable)
}

function highestOf(
	deployment: Deployment,
	kept: Awaited<ReturnType<typeof ownedReplicaSets>>,
	variable: string,
): string | undefined {
	return [deployment.spec.template, ...kept.map((item) => item.spec.template)]
		.flatMap((version) => plainValue(version, variable) ?? [])
		.reduce<string | undefined>((most, value) => (most === undefined || value > most ? value : most), undefined)
}

/**
 * A variable whose highest value, compared as text, names the version in charge: a version that is put back has to rank
 * above the one it replaces, so it gets `next` of the highest value any kept version has.
 */
export interface RankedVariable {
	readonly variable: string
	readonly next: (highest: string) => string
}

/**
 * Writes the pod template of the Deployment's `revision` back into it, as `kubectl rollout undo --to-revision` does.
 * `'reverted'` once written, or when the Deployment's template is that revision's already: a successor whose
 * predecessor's write landed finds it so, before or after the controller renumbered the ReplicaSet, and writes nothing.
 * `'revision_gone'` when no ReplicaSet of the Deployment carries that revision any more; `'absent'` when there is no
 * Deployment.
 *
 * The write is a server-side apply under Fabrika's field manager, like every other, so the restored template has one
 * owner and the next deploy's apply removes what it leaves out (a `PUT` would add a second owner, which keeps such a
 * field). It carries the whole `spec` as read, since an apply removes what Fabrika's previous apply set and this one
 * leaves out, and the `resourceVersion` it was read at as a precondition: a write in between is a `409 Conflict`, never
 * overwritten, and the caller reads the Deployment again.
 *
 * With `from`, only a Deployment whose template carries that annotation is reverted; any other is `'superseded'`, so a
 * caller that decided on an earlier read never takes back a template written since.
 *
 * With `ranked`, the template comes back with that one variable raised, where it has the variable and does not hold the
 * highest value already. It is then a version of its own to Kubernetes, which starts new pods for it. A template that
 * differs from the revision's in that variable alone counts as put back.
 *
 * UNVERIFIED: that the API server takes a `resourceVersion` in an apply's body as a precondition, and the
 * `revision-history` annotation's form (revisions joined by commas), follow the API reference and the Deployment
 * controller's sources; the first live cluster checks both.
 */
export async function revertDeployment(
	client: KubernetesClient,
	namespace: string,
	name: string,
	revision: string,
	signal?: AbortSignal,
	from?: { readonly annotation: string; readonly value: string },
	ranked?: RankedVariable,
): Promise<'reverted' | 'revision_gone' | 'absent' | 'superseded'> {
	if (!REVISION.test(revision)) throw new Error('revertDeployment: the revision is not a revision number')
	if (!KUBERNETES_NAME.test(namespace) || !KUBERNETES_NAME.test(name)) throw new Error('revertDeployment: the namespace or name is not a name')
	const deployment = await readDeployment(client, namespace, name, signal)
	if (deployment === null) return 'absent'
	const owned = await ownedReplicaSets(client, namespace, deployment, signal)
	const target = owned.find((item) => carriesRevision(item.metadata.annotations, revision))
	if (target === undefined) return 'revision_gone'
	const template = target.spec.template
	const labels = Object.fromEntries(Object.entries(template.metadata?.labels ?? {}).filter(([key]) => key !== POD_TEMPLATE_HASH))
	const kept: PodTemplate = { ...template, metadata: { ...template.metadata, labels } }
	const current = deployment.spec.template
	const rank = ranked === undefined ? undefined : plainValue(kept, ranked.variable)
	const compared = ranked === undefined || rank === undefined ? current : withPlainValue(current, ranked.variable, rank)
	if (canonicalJson(kept) === canonicalJson(compared)) return 'reverted'
	if (from !== undefined && templateAnnotation(deployment, from.annotation) !== from.value) return 'superseded'
	let restored = kept
	if (ranked !== undefined && rank !== undefined) {
		const highest = highestOf(deployment, owned, ranked.variable)
		if (highest !== undefined && highest !== rank) restored = withPlainValue(kept, ranked.variable, ranked.next(highest))
	}
	const metadata = {
		name,
		namespace,
		...(deployment.metadata.labels === undefined ? {} : { labels: deployment.metadata.labels }),
		resourceVersion: deployment.metadata.resourceVersion,
	}
	await client.call(
		'Deployments.Revert',
		{
			method: 'PATCH',
			address: deploymentAddress(namespace, name),
			body: { apiVersion: 'apps/v1', kind: 'Deployment', metadata, spec: { ...deployment.spec, template: restored } },
		},
		appliedSchema,
		signal,
	)
	return 'reverted'
}

/**
 * The Job, or `null` when there is none: never created, or removed a day after it finished (`jobObject`'s
 * `ttlSecondsAfterFinished`). The two read alike, so a caller that recorded its create's request before the call and
 * now finds no Job reads the outcome as unknown and fails the run. It never creates the Job again, which after a long
 * outage would run a migration twice.
 */
export async function readJob(client: KubernetesClient, namespace: string, name: string, signal?: AbortSignal): Promise<Job | null> {
	try {
		return (await client.call('Jobs.Get', { method: 'GET', address: jobAddress(namespace, name) }, jobSchema, signal)).value
	} catch (error) {
		if (isNotFound(error)) return null
		throw error
	}
}

/** The Jobs of the namespace that carry all of `labels`. */
export async function listJobs(
	client: KubernetesClient,
	namespace: string,
	labels: Readonly<Record<string, string>>,
	signal?: AbortSignal,
): Promise<readonly Job[]> {
	const request = { method: 'GET', address: jobAddress(namespace), query: [['labelSelector', selectorOf(labels)]] } as const
	return (await client.call('Jobs.List', request, z.object({ items: z.array(jobSchema) }), signal)).value.items
}

/**
 * Where a Job is: `succeeded` (its `Complete` condition is true), `failed` (`Failed`, which its deadline and its one
 * attempt both lead to), or `running`. An interim condition (`SuccessCriteriaMet`, `FailureTarget`) is still running:
 * the Job's pods may not have stopped.
 */
export function jobState(job: Job): 'running' | 'succeeded' | 'failed' {
	const conditions = job.status?.conditions ?? []
	if (conditions.some((entry) => entry.type === 'Complete' && entry.status === 'True')) return 'succeeded'
	if (conditions.some((entry) => entry.type === 'Failed' && entry.status === 'True')) return 'failed'
	return 'running'
}
