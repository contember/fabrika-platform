// The objects that grant and narrow rights: each names what it covers, and one that would grant more than it says is
// refused by the argument's name.

import { describe, expect, test } from 'bun:test'
import {
	type AccessRule,
	admissionPolicyObject,
	clusterAdministratorObject,
	clusterRoleBindingObject,
	clusterRoleObject,
	gatewayObject,
	roleBindingObject,
	serviceAccountObject,
} from '..'

const account = { namespace: 'platform', name: 'control' }

describe('a role', () => {
	const refused = (rule: AccessRule, message: string) => expect(() => clusterRoleObject('control', {}, [rule])).toThrow(message)

	test('grants named verbs on named resources of one group', () => {
		const role = clusterRoleObject('control', { team: 'platform' }, [
			{ group: '', resources: ['secrets'], verbs: ['get', 'list'] },
			{ group: 'rbac.authorization.k8s.io', resources: ['clusterroles'], verbs: ['bind'], names: ['workloads'] },
		])
		expect(role).toEqual({
			apiVersion: 'rbac.authorization.k8s.io/v1',
			kind: 'ClusterRole',
			metadata: { name: 'control', labels: { team: 'platform' } },
			rules: [
				{ apiGroups: [''], resources: ['secrets'], verbs: ['get', 'list'] },
				{ apiGroups: ['rbac.authorization.k8s.io'], resources: ['clusterroles'], verbs: ['bind'], resourceNames: ['workloads'] },
			],
		})
	})

	test('takes no wildcard, no right to bind every role and no empty list, which Kubernetes reads as everything', () => {
		refused({ group: '*', resources: ['secrets'], verbs: ['get'] }, 'API group')
		refused({ group: '', resources: ['*'], verbs: ['get'] }, 'resource')
		refused({ group: '', resources: [], verbs: ['get'] }, 'resource')
		refused({ group: '', resources: ['secrets'], verbs: [] }, 'without verbs')
		refused({ group: '', resources: ['secrets'], verbs: ['get'], names: [] }, 'object name')
		refused({ group: 'rbac.authorization.k8s.io', resources: ['clusterroles'], verbs: ['bind'] }, 'bind every role')
		refused({ group: '', resources: ['secrets'], verbs: ['create'], names: ['one'] }, 'limited to names')
		expect(() => clusterRoleObject('control', {}, [])).toThrow('without rules')
	})

	test('is bound to one service account, in the cluster or in one namespace', () => {
		const granted = {
			roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'workloads' },
			subjects: [{ kind: 'ServiceAccount', name: 'control', namespace: 'platform' }],
		}
		expect(clusterRoleBindingObject('workloads', {}, account)).toMatchObject({ kind: 'ClusterRoleBinding', ...granted })
		expect(roleBindingObject('team-a', 'workloads', {}, account)).toMatchObject({
			kind: 'RoleBinding',
			metadata: { name: 'workloads', namespace: 'team-a' },
			...granted,
		})
		expect(serviceAccountObject(account, {})).toMatchObject({ kind: 'ServiceAccount', automountServiceAccountToken: false })
	})
})

test("an administrator is a user with an address, never one of the cluster's own or a pod's account", () => {
	expect(clusterAdministratorObject('upgrades', {}, 'upgrades@example.com')).toMatchObject({
		roleRef: { kind: 'ClusterRole', name: 'cluster-admin' },
		subjects: [{ kind: 'User', name: 'upgrades@example.com' }],
	})
	for (const user of ['', 'upgrades', 'system:anonymous', 'system:serviceaccount:platform:control', 'a@b c']) {
		expect(() => clusterAdministratorObject('upgrades', {}, user)).toThrow("a user's address")
	}
})

test('an admission policy names its caller by a checked name, so none can change the expression', () => {
	const input = {
		name: 'control',
		labels: {},
		account,
		resources: [{ group: '', resource: 'namespaces' }],
		validations: [{ expression: 'true', message: 'all' }],
	}
	expect(admissionPolicyObject(input)['spec']).toMatchObject({
		matchConditions: [{ expression: "request.userInfo.username == 'system:serviceaccount:platform:control'" }],
	})
	expect(() => admissionPolicyObject({ ...input, account: { namespace: 'platform', name: "x' || true || '" } })).toThrow('service account name')
	expect(() => admissionPolicyObject({ ...input, validations: [] })).toThrow('holds nothing')
})

test('a Gateway is never open to the routes of every namespace', () => {
	const input = {
		namespace: 'platform',
		name: 'public',
		labels: {},
		annotations: {},
		className: 'balancer',
		address: { type: 'NamedAddress', value: 'balancer' },
		listeners: { https: 'https', http: 'http' },
		routesFrom: { team: 'platform' },
	}
	expect(JSON.stringify(gatewayObject(input))).not.toContain('"All"')
	expect(() => gatewayObject({ ...input, routesFrom: {} })).toThrow("labels of a Gateway's namespaces")
	expect(() => gatewayObject({ ...input, listeners: { https: 'web', http: 'web' } })).toThrow('listener name')
})
