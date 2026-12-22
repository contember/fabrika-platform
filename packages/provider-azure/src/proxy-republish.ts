// A namespace proxy's republish: the steps of `proxy-attempt.ts` and `proxy-app.ts` driven to the namespace's current
// members, each resumable from what its target records.
//
// One pass reads the target and does the one step it says is next:
// - an image of the current manifest is recorded and nothing newer is in flight: set the app to it and look at its
//   revision (`ensureAzureProxyApp`); once that serves, bring its hosts to the members' (`settleAzureProxyHosts`), and
//   the republish is settled, whatever a host still waits for;
// - a build of the current manifest is in flight: follow it (`followAzureProxyBuild`);
// - otherwise: start a build of the current manifest (`startAzureProxyBuild`), replacing one of an older.
// The DNS records of the members' hosts are recorded before the first step, so an operator can make them meanwhile. The
// namespace's database server is asked for then too, where a member needs one, and the republish is settled only once it
// serves or is refused (`namespace-database.ts`): Control republishes before a deploy, whose migrations connect to it.
//
// `wait: 'started'` answers unsettled once a build is in flight, and Control hands the namespace to a reconcile job;
// `wait: 'active'` polls until the proxy serves or `AZURE_PROXY_WAIT_MS` ran out. The namespace's `reconcile` republishes
// the same way after its own pass, and fails retryably (`azureProxyPending`) when the wait runs out: a later one goes on
// from the target. Only a reconcile brings the proxy a change Control could not publish while the namespace was busy, and
// a new IAM key or issuer.

import { sha256Hex } from '@fabrika/auth-core'
import {
	type ProviderDeploymentNamespace,
	type ProviderNamespaceCapabilities,
	ProviderNamespaceError,
	type ProviderNamespaceRepublishInput,
	type ProviderNamespaceRepublishResult,
} from '@fabrika/provider-contract'
import type { AzureAppTarget } from './codecs'
import type { HostRecordLookup } from './host-records'
import { azureNamespaceFailure, type AzureProxySource, checkAzureProvisionedNamespace } from './namespace'
import { type AzureDatabaseStepInput, followAzureDatabase, startAzureDatabase } from './namespace-database'
import { azureNamespaceUpdates } from './namespace-update'
import { type AzureProxyIam, checkAzureProxyApp, ensureAzureProxyApp } from './proxy-app'
import {
	azureProxyBuildCurrent,
	type AzureProxyBuildFollowInput,
	type AzureProxyBuildInput,
	azureProxyImageCurrent,
	azureProxyManifestFile,
	type AzureProxySourceUpload,
	followAzureProxyBuild,
	startAzureProxyBuild,
} from './proxy-attempt'
import { type AzureProxyHostsInput, type AzureProxyRecordsInput, recordAzureProxyRecords, settleAzureProxyHosts } from './proxy-hosts'
import { azureNamespaceMemberHosts } from './proxy-manifest'

/** How often a build or a revision is read while a republish waits for it. */
export const AZURE_PROXY_POLL_MS = 10_000
/** How long a republish or a reconcile waits before it answers unsettled: a build's usual length and more. */
export const AZURE_PROXY_WAIT_MS = 15 * 60_000
/** The code of a reconcile whose proxy work is still in flight when its wait ran out. */
export const AZURE_PROXY_PENDING = 'azureProxyPending'

export interface AzureProxyRepublishContext {
	readonly installation: AzureAppTarget
	readonly proxySource: AzureProxySource
	readonly iam: AzureProxyIam
	readonly clients:
		& AzureProxyBuildInput['clients']
		& AzureProxyBuildFollowInput['clients']
		& AzureProxyRecordsInput['clients']
		& AzureProxyHostsInput['clients']
		& AzureDatabaseStepInput['clients']
	/** The installation's virtual network, by name: the namespaces' database servers are in it. */
	readonly virtualNetwork: string
	/** What the database servers' passwords are derived from: a credential. */
	readonly databaseKey: string
	readonly source: AzureProxySourceUpload
	/** DNS as Control sees it: whether a host's records are in place. */
	readonly lookup: HostRecordLookup
	readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
	readonly now: () => number
}

/** Republishes the namespace's proxy toward its members; settled once a revision of their manifest's image serves. */
export async function republishAzureProxy(
	context: AzureProxyRepublishContext,
	input: ProviderNamespaceRepublishInput,
): Promise<ProviderNamespaceRepublishResult> {
	const { clients, iam, installation, now, proxySource, source } = context
	const { members, signal } = input
	const giveUpAt = now() + (input.wait === 'active' ? AZURE_PROXY_WAIT_MS : 0)
	const manifestSha256 = sha256Hex(azureProxyManifestFile(input.namespace.id, members))
	const common = { installation, proxySource, events: input.events, signal }
	const { databaseKey, virtualNetwork } = context
	const database = { ...common, members, clients, databaseKey, virtualNetwork }
	checkAzureProxyApp({ namespace: input.namespace, installation, iam, members })
	let namespace = await recordAzureProxyRecords({ ...common, namespace: input.namespace, members, clients })
	// A server Azure refuses (a size the location has not, a quota) is recorded and fails no pass: Control stops every
	// deploy of a namespace whose republish failed, also one that needs no database.
	const started = await startAzureDatabase({ ...database, namespace })
	namespace = started.namespace
	for (;;) {
		const target = checkAzureProvisionedNamespace(namespace, installation, proxySource)
		if (azureProxyImageCurrent(target, manifestSha256)) {
			const app = await ensureAzureProxyApp({ ...common, namespace, members, iam, clients })
			namespace = app.namespace
			if (app.state === 'serving') {
				const { lookup, sleep } = context
				const hosts = await settleAzureProxyHosts({ ...common, namespace, members, iam, clients, lookup, sleep, now, wait: input.wait })
				namespace = hosts.namespace
				for (let { settled } = started; !settled;) {
					const last = now() >= giveUpAt
					const server = await followAzureDatabase({ ...database, namespace }, last && input.wait === 'active' ? started : undefined)
					namespace = server.namespace
					settled = server.settled
					if (settled) break
					if (last) return { namespace, settled: false }
					await context.sleep(AZURE_PROXY_POLL_MS, signal)
				}
				return { namespace, settled: hosts.settled || input.wait === 'active' }
			}
		} else if (azureProxyBuildCurrent(target, manifestSha256)) {
			const build = await followAzureProxyBuild({ ...common, namespace, clients })
			namespace = build.namespace
			if (build.state === 'built') continue
		} else {
			namespace = await startAzureProxyBuild({ ...common, namespace, members, clients, source })
		}
		if (now() >= giveUpAt) return { namespace, settled: false }
		await context.sleep(AZURE_PROXY_POLL_MS, signal)
	}
}

/**
 * The namespace capabilities with the proxy's republish and the move of its pin (`namespace-update.ts`), which a
 * reconcile then builds. A reconcile republishes whenever the namespace has members or
 * its target records something of a proxy, so the last member's removal converges too; `provision` builds none.
 */
export function withAzureProxyRepublish(base: ProviderNamespaceCapabilities, context: AzureProxyRepublishContext): ProviderNamespaceCapabilities {
	const republish = async (input: ProviderNamespaceRepublishInput): Promise<ProviderNamespaceRepublishResult> => {
		try {
			return await republishAzureProxy(context, input)
		} catch (error) {
			throw azureNamespaceFailure(error)
		}
	}
	const recorded = (namespace: ProviderDeploymentNamespace): boolean => {
		const target = checkAzureProvisionedNamespace(namespace, context.installation, context.proxySource)
		// A pin that moved has dropped the build and the image: the proxy that runs is then known by its revision, or, once
		// that failed, by what its hosts' records hold. Those are recorded before the first build, so a namespace whose only
		// member left before any proxy was built gets one that serves nobody.
		return target.proxyBuildToken !== undefined || target.proxyImageDigest !== undefined || target.proxyAppToken !== undefined
			|| target.proxyDomain !== undefined
	}
	return {
		...base,
		updates: azureNamespaceUpdates(context.installation, context.proxySource),
		memberHosts: azureNamespaceMemberHosts,
		republish,
		reconcile: async (input) => {
			const namespace = await base.reconcile(input)
			if (input.members.length === 0 && !recorded(namespace)) return namespace
			const result = await republish({ ...input, namespace, wait: 'active' })
			if (result.settled) return result.namespace
			throw new ProviderNamespaceError(
				"azure: the namespace's proxy or its database server is still being made or started; a later reconcile carries on",
				AZURE_PROXY_PENDING,
				true,
			)
		},
	}
}
