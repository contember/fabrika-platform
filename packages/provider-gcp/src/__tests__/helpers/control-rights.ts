// The fake API server as Control meets it: a call its rights do not cover (`installation/cluster.ts`) answers 403.
// So a client or a step that makes a new kind of call fails its test until the role has a rule for it, and a call into a
// namespace Control has not bound its role in fails too. Only the rules' verbs and resources are played: neither the
// admission policy (which names a namespace or a binding may have) nor the names `bind` is limited to.

import { type AccessRule, kubernetesPath, type KubernetesVerb, roleBindingAddress, roleBindingObject } from '@fabrika/kubernetes'
import type { FakeKubernetes } from '@fabrika/kubernetes/testing'
import { GCP_CONTROL_CLUSTER_RULES, GCP_CONTROL_NAMESPACE_RULES } from '../../installation/cluster'
import { GCP_CONTROL_NAMESPACE_ROLE } from '../../resources'

export const CONTROL_ACCOUNT = { namespace: 'fabrika', name: 'control' }

const bindingPath = (namespace: string): string => kubernetesPath(roleBindingAddress(namespace, GCP_CONTROL_NAMESPACE_ROLE))

/** Binds Control's role in `namespace`, as a pass over that namespace did before. */
export function grantControl(cluster: FakeKubernetes, namespace: string): void {
	const object = roleBindingObject(namespace, GCP_CONTROL_NAMESPACE_ROLE, {}, CONTROL_ACCOUNT)
	cluster.seed(bindingPath(namespace), {
		...object,
		metadata: { name: GCP_CONTROL_NAMESPACE_ROLE, uid: `uid-role-${namespace}`, resourceVersion: '1' },
	})
}

const PATH = /^\/(?:api\/v1|apis\/(?<group>[^/]+)\/[^/]+)\/(?:namespaces\/(?<namespace>[^/]+)\/)?(?<resource>[a-z]+)(?:\/(?<name>[^/]+))?$/

/** The verbs RBAC asks of a request: a server-side apply that makes the object is a `create` as well. */
function verbsOf(method: string, named: boolean, exists: boolean): readonly KubernetesVerb[] {
	switch (method) {
		case 'GET':
			return [named ? 'get' : 'list']
		case 'POST':
			return ['create']
		case 'PATCH':
			return exists ? ['patch'] : ['patch', 'create']
		case 'DELETE':
			return ['delete']
		default:
			throw new Error(`no right covers ${method}`)
	}
}

const covers = (rules: readonly AccessRule[], group: string, resource: string, verb: KubernetesVerb): boolean =>
	rules.some((rule) => rule.group === group && rule.resources.includes(resource) && rule.verbs.includes(verb))

/** `cluster.fetch` for Control: what it has no right to is refused before the server looks at it. */
export function asControl(cluster: FakeKubernetes): FakeKubernetes['fetch'] {
	return (url, init) => {
		const path = new URL(url).pathname
		const { group = '', namespace, resource = '', name } = PATH.exec(path)?.groups ?? {}
		const bound = namespace !== undefined && cluster.get(`/api/v1/namespaces/${namespace}`) !== undefined
			&& cluster.get(bindingPath(namespace)) !== undefined
		const rules = [...GCP_CONTROL_CLUSTER_RULES, ...(bound ? GCP_CONTROL_NAMESPACE_RULES : [])]
		const verbs = verbsOf(init.method ?? 'GET', name !== undefined, cluster.get(path) !== undefined)
		if (verbs.every((verb) => covers(rules, group, resource, verb))) return cluster.fetch(url, init)
		const body = { kind: 'Status', apiVersion: 'v1', status: 'Failure', reason: 'Forbidden', code: 403 }
		return Promise.resolve(new Response(JSON.stringify(body), { status: 403, headers: { 'content-type': 'application/json' } }))
	}
}
