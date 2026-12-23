// What gives the hosts of a proxy their names and certificates: a managed environment's generated domain and verification
// code, and its managed certificates. The operator's command reads them for the platform's hosts, whose certificates a
// template makes (`installation/platform-proxy.ts`); Control reads and requests those of a namespace's (`proxy-hosts.ts`).
//
// UNVERIFIED, from Microsoft's REST reference and never called: the fields' names, and a certificate's states, of which
// `Succeeded` alone is read as issued and any unknown one as still pending.

import { z } from 'zod'
import { armClient, type ArmClientOptions, armResourcePath, type ArmScope, isNotFound } from './arm'
import { MANAGED_ENVIRONMENT_API_VERSION } from './placement'

const NAME = /^[a-z0-9](?:-?[a-z0-9]){0,62}$/
/** A host in lowercase, such as the generated domain `calmsea-12ab34cd.germanywestcentral.azurecontainerapps.io`. */
export const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/
export const VERIFICATION_ID = /^[A-Za-z0-9]{16,128}$/

export interface PlatformEdge {
	/** What every app's generated name ends with. */
	readonly defaultDomain: string
	/** What a host's `asuid` record holds, so Azure knows that whoever binds the host owns its zone. It is public there. */
	readonly verificationId: string
}

export interface HostCertificate {
	readonly host: string
	readonly state: 'issued' | 'pending' | 'failed'
}

export interface PlatformEdgeClient {
	/** The environment's domain and code, or `null` when there is no environment of that name. */
	getEdge(environment: string, signal?: AbortSignal): Promise<PlatformEdge | null>
	/** `null` when the environment has no certificate of that name. */
	getCertificate(environment: string, name: string, signal?: AbortSignal): Promise<HostCertificate | null>
	/**
	 * Asks for a certificate of `host`, which an app of the environment must have already. Azure validates it by the
	 * host's CNAME and issues it later; the same request again changes nothing.
	 */
	putCertificate(
		environment: string,
		name: string,
		certificate: { readonly host: string; readonly location: string },
		signal?: AbortSignal,
	): Promise<void>
}

const edgeSchema = z.object({
	properties: z.object({
		defaultDomain: z.string().regex(DOMAIN),
		customDomainConfiguration: z.object({ customDomainVerificationId: z.string().regex(VERIFICATION_ID) }),
	}),
})
const certificateSchema = z.object({
	properties: z.object({ subjectName: z.string().max(253), provisioningState: z.string().max(64).nullish() }),
})

const FAILED: ReadonlySet<string> = new Set(['Failed', 'Canceled', 'DeleteFailed'])

export function platformEdgeClient(options: ArmClientOptions, scope: ArmScope): PlatformEdgeClient {
	const arm = armClient(options)
	const path = (environment: string, ...segments: readonly string[]): string => {
		if (![environment, ...segments].every((segment) => NAME.test(segment) || segment === 'managedCertificates')) {
			throw new Error("Container Apps: an environment's or a certificate's name is not one")
		}
		return armResourcePath(scope, 'Microsoft.App', ['managedEnvironments', environment, ...segments])
	}
	const missing = async <T>(call: Promise<T>): Promise<T | null> => {
		try {
			return await call
		} catch (error) {
			if (isNotFound(error)) return null
			throw error
		}
	}
	return {
		async getEdge(environment, signal) {
			const request = { method: 'GET', path: path(environment), apiVersion: MANAGED_ENVIRONMENT_API_VERSION } as const
			const answer = await missing(arm.call('ManagedEnvironments.Get', request, edgeSchema, signal))
			if (answer === null) return null
			const { defaultDomain, customDomainConfiguration } = answer.value.properties
			return { defaultDomain, verificationId: customDomainConfiguration.customDomainVerificationId }
		},
		async getCertificate(environment, name, signal) {
			const request = { method: 'GET', path: path(environment, 'managedCertificates', name), apiVersion: MANAGED_ENVIRONMENT_API_VERSION } as const
			const answer = await missing(arm.call('ManagedCertificates.Get', request, certificateSchema, signal))
			if (answer === null) return null
			const { subjectName, provisioningState } = answer.value.properties
			const state = provisioningState ?? ''
			return { host: subjectName.toLowerCase(), state: state === 'Succeeded' ? 'issued' : FAILED.has(state) ? 'failed' : 'pending' }
		},
		async putCertificate(environment, name, { host, location }, signal) {
			if (!DOMAIN.test(host)) throw new Error('Container Apps: the host of a certificate is not a host')
			const body = { location, properties: { subjectName: host, domainControlValidation: 'CNAME' } }
			const request = {
				method: 'PUT',
				path: path(environment, 'managedCertificates', name),
				apiVersion: MANAGED_ENVIRONMENT_API_VERSION,
				body,
			} as const
			await arm.call('ManagedCertificates.CreateOrUpdate', request, certificateSchema, signal)
		},
	}
}
