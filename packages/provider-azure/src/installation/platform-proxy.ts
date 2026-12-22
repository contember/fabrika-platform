// The platform's proxy on Azure: the manifest its image is built with, and its container app, the one public entry of
// IAM, Control and Operations (ADR-0022), with a managed certificate for each host. No command deploys it yet.
//
// - **After the services**, in templates of its own: the proxy would answer a public request before what it fronts does.
// - **External HTTP ingress**, which ends TLS and redirects plain HTTP to HTTPS. It ends a request after 240 seconds. The
//   proxy routes by host, so Azure's generated name of the app, which no manifest names, answers 404.
// - **No forwarding header is trusted.** Microsoft says the rightmost `X-Forwarded-For` is Azure's own, and not which
//   address its ingress calls the container from. A guessed range could let a caller choose their address, so the image
//   is built without one, as on Zerops, and `FABRIKA_IAM_CLIENT_ADDRESS_HEADER` is not set. The price: IAM records no
//   address of a visitor, and its limits per client are off for sign-in, recovery and workload keys, where the ones per
//   account and for the whole installation remain. Nothing reads the scheme from `X-Forwarded-Proto`: it is the
//   manifest's.
// - **A host gets its certificate in three deployments.** Azure issues one only for a host an app of the environment
//   already has, and an app can bind only a certificate that exists: first the proxy with the host unbound
//   (`certified: false`), then `azureProxyCertificatesTemplate`, then the proxy with the host bound. The operator's
//   command finds which certificates exist and are issued before it renders: a bound host rendered as uncertified would
//   lose its TLS.
// - **Two DNS records a host, before the first deployment**: a CNAME straight to the app's generated name (not through
//   another name or a CDN's proxy, which Microsoft says stops issuance and renewal), and a TXT `asuid.<host>` with
//   Azure's verification code. The app does not exist yet, so both values come from the environment: the name is
//   `proxy.<defaultDomain>` and the code its `customDomainConfiguration.customDomainVerificationId`.
// - **The renewals need what the first certificate needed**: both records, and an app DigiCert's addresses can reach, so
//   an ingress restricted by address loses its certificates later. The validation is by CNAME, so a host cannot be the
//   apex of its zone. Where the zone has CAA records, one must allow `digicert.com`.
//
// UNVERIFIED, from Microsoft's reference and none deployed: the three deployments and their order, that a host without a
// certificate is accepted with `bindingType: 'Disabled'`, that the environment's name and code are the app's, and that
// the ingress hands the visitor's `Host` through.

import {
	type HttpsPlatformManifest,
	httpsPlatformManifest,
	type PlatformHosts,
	platformOrigin,
	type PlatformProxyService,
} from '@fabrika/installation-init'
import { createHash } from 'node:crypto'
import { armResourcePath } from '../azure/arm'
import { CONTAINER_APPS_API_VERSION } from '../azure/container-apps'
import type { AzureCoordinates } from './coordinates'
import { PLATFORM_PROXY_MANIFEST_TEMPLATE } from './generated/platform-proxy-manifest'
import type { AzureGroupTemplate, Json } from './group-template'
import { AZURE_PROXY_REPOSITORY, checkedPublicHost } from './images'
import { azurePlatformModel } from './platform-model'
import {
	type AzureServiceVariables,
	checkedVariables,
	platformContainer,
	platformGroupTemplate,
	platformProbes,
	platformWorkload,
	secretVersionsDigest,
	templateLiteral,
	type Variables,
} from './platform-services'
import { AZURE_PLATFORM_RESOURCE } from './platform-template'

/** The proxy's container app, whose generated name every public host is a CNAME of. */
export const AZURE_PROXY_APP = 'proxy'
/** vCPU; the memory is twice as many GiB. */
export const AZURE_PROXY_CPU = 0.5

const FRONTED: readonly PlatformProxyService[] = ['iam', 'control', 'operations']

const refuse = (what: string): never => {
	throw new Error(`azure proxy: ${what}`)
}

/** The three hosts, each of the one form and no two the same. */
function checkedHosts(hosts: PlatformHosts): PlatformHosts {
	const all = FRONTED.map((service) => checkedPublicHost(hosts[service]))
	if (new Set(all).size !== all.length) refuse('two of the hosts are the same')
	return hosts
}

/** The manifest the proxy's image is built with, and what the services derive from it. */
export const azurePlatformManifest = (hosts: PlatformHosts, options: { readonly mcp: boolean }): HttpsPlatformManifest =>
	httpsPlatformManifest(PLATFORM_PROXY_MANIFEST_TEMPLATE, checkedHosts(hosts), options)

/** A host's certificate in the platform's environment: another host is another certificate, beside the one that serves. */
export const azureProxyCertificateName = (service: PlatformProxyService, host: string): string =>
	`${service}-${createHash('sha256').update(host, 'utf8').digest('hex').slice(0, 12)}`

export interface AzureProxyInput {
	readonly coordinates: AzureCoordinates
	/** The digest the proxy's image was pushed under (`images.ts`), built with the manifest of the same hosts. */
	readonly proxyDigest: string
	readonly hosts: PlatformHosts
	/** Whether a host's certificate (`azureProxyCertificateName`) exists and is issued. */
	readonly certified: Readonly<Record<PlatformProxyService, boolean>>
	readonly variables: AzureServiceVariables
}

/** The proxy's container app, deployed after the services answer. */
export function azureProxyTemplate(input: AzureProxyInput): AzureGroupTemplate {
	const hosts = checkedHosts(input.hosts)
	const { ports, jobs, entry } = azurePlatformModel.services.proxy
	const listener = ports.find((port) => port.name === 'http')
	if (listener === undefined || jobs.length > 0 || entry !== undefined) {
		return refuse('it is rendered with one public port, no job and an image that starts itself, which the model does not give')
	}
	const { values, secretVersions } = checkedVariables('proxy', input.variables, [])
	if (values.get('FABRIKA_IAM_ISSUER') !== platformOrigin('https', hosts.iam)) refuse("FABRIKA_IAM_ISSUER is not IAM's host")
	const variables: Variables = [
		...[...values].map(([name, value]) => [name, templateLiteral(value)] as const),
		secretVersionsDigest(secretVersions),
	]
	const workload = platformWorkload(input.coordinates, 'proxy', { repository: AZURE_PROXY_REPOSITORY, digest: input.proxyDigest })
	const scope = { subscriptionId: input.coordinates.subscriptionId, resourceGroup: input.coordinates.platformResourceGroup }
	const customDomains = FRONTED.map((service): Json => {
		const name = hosts[service]
		if (!input.certified[service]) return { name, bindingType: 'Disabled' }
		const certificate = ['managedEnvironments', AZURE_PLATFORM_RESOURCE, 'managedCertificates', azureProxyCertificateName(service, name)]
		return { name, bindingType: 'SniEnabled', certificateId: armResourcePath(scope, 'Microsoft.App', certificate) }
	})
	return platformGroupTemplate([
		workload.resource('containerApps', AZURE_PROXY_APP, secretVersions, {
			activeRevisionsMode: 'Single',
			ingress: { external: true, transport: 'http', targetPort: listener.port, allowInsecure: false, customDomains },
		}, {
			containers: [{
				...platformContainer('server', workload.image, AZURE_PROXY_CPU, undefined, variables, secretVersions),
				probes: platformProbes('proxy'),
			}],
			scale: { minReplicas: 1, maxReplicas: 1 },
		}),
	])
}

/** The certificate of each host, deployed once the proxy's app has the hosts and their DNS records are in place. */
export function azureProxyCertificatesTemplate(input: Pick<AzureProxyInput, 'coordinates' | 'hosts'>): AzureGroupTemplate {
	const hosts = checkedHosts(input.hosts)
	return platformGroupTemplate(FRONTED.map((service) => ({
		type: 'Microsoft.App/managedEnvironments/managedCertificates',
		apiVersion: CONTAINER_APPS_API_VERSION,
		name: `${AZURE_PLATFORM_RESOURCE}/${azureProxyCertificateName(service, hosts[service])}`,
		location: input.coordinates.location,
		properties: { subjectName: hosts[service], domainControlValidation: 'CNAME' },
	})))
}
