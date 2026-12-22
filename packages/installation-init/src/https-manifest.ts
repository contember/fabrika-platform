// The platform proxy's manifest of an installation whose proxy routes by host behind one https entry (AWS's balancer,
// Azure's ingress): the platform's three apps, each on its own host and dialled at the template's own private upstream,
// OAuth served under IAM's public origin. The manifest is baked into the proxy's image, so new hosts build a new image;
// what the services derive from it goes to their variables in the same run.

import { encodeProxyManifestJson } from '@fabrika/proxy-core/manifest'
import { createHash } from 'node:crypto'
import { platformIamOAuthConfig } from './mcp'
import {
	type PlatformHosts,
	platformOAuthResourceVerifiedBy,
	platformOrigin,
	platformProxyAppFor,
	type PlatformProxyComposition,
	type PlatformProxyManifestTemplate,
	platformServiceTableDigest,
	resolvePlatformProxyManifest,
} from './proxy-manifest'
import type { DeployedServiceInput } from './service-environment'

/** The manifest an installation's proxy image is built with, and what the services derive from it. */
export interface HttpsPlatformManifest {
	/** The document, as the image build reads it. */
	readonly json: string
	/** The SHA-256 of `json`'s UTF-8 bytes, in hex. */
	readonly sha256: string
	/** What `deployedServiceEnvironment` takes from the manifest. */
	readonly deployed: Pick<DeployedServiceInput, 'controlTableDigest' | 'oauthConfig' | 'operationsOAuthResource'>
}

/** `template` (the provider's generated copy) on the installation's hosts, `mcp` saying whether MCP authoring is on. */
export function httpsPlatformManifest(
	template: PlatformProxyManifestTemplate,
	hosts: PlatformHosts,
	options: { readonly mcp: boolean },
): HttpsPlatformManifest {
	const composition: PlatformProxyComposition = {
		scheme: 'https',
		placement: { iam: { hosts: [hosts.iam] }, control: { hosts: [hosts.control] }, operations: { hosts: [hosts.operations] } },
		authorizationServer: platformOrigin('https', hosts.iam),
		mcp: options.mcp,
	}
	const manifest = resolvePlatformProxyManifest(template, composition)
	const json = encodeProxyManifestJson(manifest)
	const operationsOAuthResource = platformOAuthResourceVerifiedBy(template, composition, 'operations')
	return {
		json,
		sha256: createHash('sha256').update(json, 'utf8').digest('hex'),
		deployed: {
			controlTableDigest: platformServiceTableDigest(manifest, platformProxyAppFor(template, 'control').id),
			oauthConfig: platformIamOAuthConfig(template, composition),
			...(operationsOAuthResource === undefined ? {} : { operationsOAuthResource }),
		},
	}
}
