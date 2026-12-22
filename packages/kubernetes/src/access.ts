// Who may do what in the cluster, rendered from plain values (ADR-0101): a service account, a ClusterRole, the bindings
// that grant one, and an admission policy that narrows what one service account may write. Pure, and refusing by the
// argument's name only, as `objects.ts` is.
//
// A right is granted by name: no rule takes `*` for a group, a resource or a verb, and none names `escalate` or
// `impersonate`, with which a caller grants itself more than it holds. `bind` is taken for named roles only.
//
// UNVERIFIED: the fields follow the Kubernetes API reference (rbac.authorization.k8s.io/v1,
// admissionregistration.k8s.io/v1); no cluster has taken them yet.

import type { KubernetesAddress } from './client'
import { KUBERNETES_NAME } from './names'

const RBAC = 'rbac.authorization.k8s.io'
const ADMISSION = 'admissionregistration.k8s.io'

/** The verbs a rule may grant. */
export type KubernetesVerb = 'get' | 'list' | 'create' | 'patch' | 'delete' | 'bind'

/** One rule of a ClusterRole: the verbs on the resources of one API group. */
export interface AccessRule {
	/** `''` for the core group. */
	readonly group: string
	readonly resources: readonly string[]
	readonly verbs: readonly KubernetesVerb[]
	/** The only objects the rule covers; absent, every one of the resource. A `create` cannot be limited so. */
	readonly names?: readonly string[]
}

/** A service account, in its namespace. */
export interface ServiceAccountName {
	readonly namespace: string
	readonly name: string
}

const GROUP = /^(?:|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?){0,5})$/
const RESOURCE = /^[a-z][a-z0-9]{0,62}$/
/** An address, so never one of the cluster's own users (`system:…`). */
const USER = /^[a-z0-9][a-z0-9._-]{0,126}@[a-z0-9][a-z0-9.-]{0,126}$/

function refuse(what: string): never {
	throw new Error(`kubernetes access: ${what} is not one Fabrika renders`)
}

function checkName(name: string, what: string): void {
	if (!KUBERNETES_NAME.test(name)) refuse(what)
}

/** Where a cluster's own object of each kind is, and a namespace's service account and role binding. */
export function serviceAccountAddress({ namespace, name }: ServiceAccountName): KubernetesAddress {
	return { group: '', version: 'v1', resource: 'serviceaccounts', namespace, name }
}
export function clusterRoleAddress(name: string): KubernetesAddress {
	return { group: RBAC, version: 'v1', resource: 'clusterroles', name }
}
export function clusterRoleBindingAddress(name: string): KubernetesAddress {
	return { group: RBAC, version: 'v1', resource: 'clusterrolebindings', name }
}
export function roleBindingAddress(namespace: string, name: string): KubernetesAddress {
	return { group: RBAC, version: 'v1', resource: 'rolebindings', namespace, name }
}
export function admissionPolicyAddress(name: string): KubernetesAddress {
	return { group: ADMISSION, version: 'v1', resource: 'validatingadmissionpolicies', name }
}
export function admissionPolicyBindingAddress(name: string): KubernetesAddress {
	return { group: ADMISSION, version: 'v1', resource: 'validatingadmissionpolicybindings', name }
}

/** A service account. Its token is mounted by the pod that asks for it, not by every pod that runs as it. */
export function serviceAccountObject(account: ServiceAccountName, labels: Readonly<Record<string, string>>): Record<string, unknown> {
	checkName(account.namespace, 'a namespace name')
	checkName(account.name, 'a service account name')
	return {
		apiVersion: 'v1',
		kind: 'ServiceAccount',
		metadata: { name: account.name, namespace: account.namespace, labels: { ...labels } },
		automountServiceAccountToken: false,
	}
}

/** A ClusterRole of `rules`: what a binding of it grants, in the whole cluster or in one namespace. */
export function clusterRoleObject(name: string, labels: Readonly<Record<string, string>>, rules: readonly AccessRule[]): Record<string, unknown> {
	checkName(name, 'a role name')
	if (rules.length === 0) refuse('a role without rules')
	return {
		apiVersion: `${RBAC}/v1`,
		kind: 'ClusterRole',
		metadata: { name, labels: { ...labels } },
		rules: rules.map(({ group, resources, verbs, names }) => {
			if (!GROUP.test(group)) refuse("a rule's API group")
			if (resources.length === 0 || resources.some((resource) => !RESOURCE.test(resource))) refuse("a rule's resource")
			if (verbs.length === 0) refuse('a rule without verbs')
			if (names?.length === 0 || names?.some((one) => !KUBERNETES_NAME.test(one))) refuse("a rule's object name")
			if (names === undefined && verbs.includes('bind')) refuse('a right to bind every role')
			if (names !== undefined && verbs.includes('create')) refuse('a create limited to names')
			return { apiGroups: [group], resources: [...resources], verbs: [...verbs], ...(names === undefined ? {} : { resourceNames: [...names] }) }
		}),
	}
}

function binding(role: string, account: ServiceAccountName) {
	checkName(role, 'a role name')
	checkName(account.namespace, "a service account's namespace name")
	checkName(account.name, 'a service account name')
	return {
		roleRef: { apiGroup: RBAC, kind: 'ClusterRole', name: role },
		subjects: [{ kind: 'ServiceAccount', name: account.name, namespace: account.namespace }],
	}
}

/** Grants the ClusterRole `role` to one service account in the whole cluster, under the role's name. */
export function clusterRoleBindingObject(
	role: string,
	labels: Readonly<Record<string, string>>,
	account: ServiceAccountName,
): Record<string, unknown> {
	return { apiVersion: `${RBAC}/v1`, kind: 'ClusterRoleBinding', metadata: { name: role, labels: { ...labels } }, ...binding(role, account) }
}

/**
 * Makes `user`, whom the cluster's own sign-in names by an address, an administrator of the cluster: the pipeline that
 * writes everything else in it. The one grant here that is not by name, so never give it to anything that runs in a pod.
 */
export function clusterAdministratorObject(name: string, labels: Readonly<Record<string, string>>, user: string): Record<string, unknown> {
	checkName(name, 'a binding name')
	if (!USER.test(user)) refuse("a user's address")
	return {
		apiVersion: `${RBAC}/v1`,
		kind: 'ClusterRoleBinding',
		metadata: { name, labels: { ...labels } },
		roleRef: { apiGroup: RBAC, kind: 'ClusterRole', name: 'cluster-admin' },
		subjects: [{ apiGroup: RBAC, kind: 'User', name: user }],
	}
}

/** Grants the ClusterRole `role` to one service account in `namespace` alone, under the role's name. */
export function roleBindingObject(
	namespace: string,
	role: string,
	labels: Readonly<Record<string, string>>,
	account: ServiceAccountName,
): Record<string, unknown> {
	checkName(namespace, 'a namespace name')
	return { apiVersion: `${RBAC}/v1`, kind: 'RoleBinding', metadata: { name: role, namespace, labels: { ...labels } }, ...binding(role, account) }
}

/**
 * Holds what one service account creates and updates of `resources` to `validations`, each a CEL expression that must
 * be true: RBAC grants a right on every object of a kind, and cannot say which names. Everybody else's writes pass. A
 * validation that cannot be evaluated (a field that is not there) refuses, as a false one does. It has no effect without
 * its binding (`admissionPolicyBindingObject`).
 */
export function admissionPolicyObject(input: {
	readonly name: string
	readonly labels: Readonly<Record<string, string>>
	readonly account: ServiceAccountName
	readonly resources: readonly { readonly group: string; readonly resource: string }[]
	readonly validations: readonly { readonly expression: string; readonly message: string }[]
}): Record<string, unknown> {
	const { account, resources, validations } = input
	checkName(input.name, 'a policy name')
	checkName(account.namespace, "a service account's namespace name")
	checkName(account.name, 'a service account name')
	if (resources.length === 0 || validations.length === 0) refuse('a policy that holds nothing')
	return {
		apiVersion: `${ADMISSION}/v1`,
		kind: 'ValidatingAdmissionPolicy',
		metadata: { name: input.name, labels: { ...input.labels } },
		spec: {
			failurePolicy: 'Fail',
			matchConstraints: {
				resourceRules: resources.map(({ group, resource }) => {
					if (!GROUP.test(group) || !RESOURCE.test(resource)) refuse("a policy's resource")
					return { apiGroups: [group], apiVersions: ['*'], operations: ['CREATE', 'UPDATE'], resources: [resource] }
				}),
			},
			matchConditions: [{
				name: 'caller',
				expression: `request.userInfo.username == 'system:serviceaccount:${account.namespace}:${account.name}'`,
			}],
			validations: validations.map(({ expression, message }) => ({ expression, message })),
		},
	}
}

/** Puts the admission policy `name` into effect in the whole cluster: what it does not take is refused. */
export function admissionPolicyBindingObject(name: string, labels: Readonly<Record<string, string>>): Record<string, unknown> {
	checkName(name, 'a policy name')
	return {
		apiVersion: `${ADMISSION}/v1`,
		kind: 'ValidatingAdmissionPolicyBinding',
		metadata: { name, labels: { ...labels } },
		spec: { policyName: name, validationActions: ['Deny'] },
	}
}
