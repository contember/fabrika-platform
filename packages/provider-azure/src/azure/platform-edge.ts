// What the operator's command reads to give the platform's hosts their names and certificates: the managed environment's
// generated domain and verification code, and the state of a managed certificate. Read alone, with the operator's own
// token: templates make both (`installation/platform-template.ts`, `installation/platform-proxy.ts`), and Control
// reads neither, so the two calls are not in its role.
//
// UNVERIFIED, from Microsoft's REST reference and never called: the fields' names, and a certificate's states, of which
// `Succeeded` alone is read as issued and any unknown one as still pending.

import { z } from 'zod'
import { armClient, type ArmClientOptions, armResourcePath, type ArmScope, isNotFound } from './arm'
import { MANAGED_ENVIRONMENT_API_VERSION } from './placement'

const NAME = /^[a-z0-9](?:-?[a-z0-9]){0,62}$/
/** A generated domain, such as `calmsea-12ab34cd.germanywestcentral.azurecontainerapps.io`. */
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const VERIFICATION_ID = /^[A-Za-z0-9]{16,128}$/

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
	}
}
