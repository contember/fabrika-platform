// The Certificate Manager calls that give one host its certificate (the Google Cloud idea's checklist, step 9): a DNS
// authorization, which answers the record the host's owner adds, a Google-managed certificate validated by it, and an
// entry of the installation's certificate map, which the balancer picks the certificate by.
//
// - All three carry the caller's name and are found by it, so a create whose answer was lost needs no marker: the next
//   pass reads the name (ADR-0044's reason does not arise). A name that is taken already is no error of a create; whose
//   it is, the resource read next says by its labels.
// - A create answers a long-running operation, which is not followed: the resource itself is read, and may not be there
//   yet.
// - Nothing here changes or deletes: a certificate that is gone takes its host down, and a new authorization asks for a
//   new DNS record. Control's account needs no right to either.
// - They are `global`, as the global external balancer asks. The authorization is a `PER_PROJECT_RECORD`: its record has a
//   name of its own, so it stands beside an `_acme-challenge` record that another platform serving the host still uses.
//
// UNVERIFIED: the fields, the states, the answer to a taken name, that `PER_PROJECT_RECORD` is taken in `global`, and how
// soon a created resource can be read follow Google's published references; none was checked against a project.

import { z } from 'zod'
import { CERTIFICATE_RESOURCE, HOST, PROJECT_ID } from './forms'
import { googleClient, type GoogleClientOptions, GoogleError, type GoogleRequest, isNotFound } from './rest'

/** What the three resources share: the host they are for, and the labels that say whose they are. */
export interface HostResource {
	readonly host: string
	readonly labels: Readonly<Record<string, string>>
}

export interface DnsAuthorization extends HostResource {
	/** The CNAME the host's owner adds and keeps; `null` until Google names it. */
	readonly record: { readonly name: string; readonly value: string } | null
}

export type CertificateState = 'provisioning' | 'active' | 'failed'

export interface ManagedCertificate extends HostResource {
	readonly state: CertificateState
	/** Why it is not issued, in Google's own word (`CONFIG`, `CAA`, `RATE_LIMITED`); `null` when Google names none. */
	readonly issue: string | null
}

export interface CertificateMapEntry extends HostResource {
	/** The names of the certificates it serves. */
	readonly certificates: readonly string[]
	/** Every frontend of the balancer serves it. */
	readonly active: boolean
}

/** One resource to create: its name, which is the certificate's and the authorization's too, its host and its labels. */
export interface HostResourceRequest extends HostResource {
	readonly name: string
}

export interface CertificateManagerClient {
	/** The authorization `name`; `null` when there is none. */
	getAuthorization(name: string, signal?: AbortSignal): Promise<DnsAuthorization | null>
	createAuthorization(request: HostResourceRequest, signal?: AbortSignal): Promise<void>
	getCertificate(name: string, signal?: AbortSignal): Promise<ManagedCertificate | null>
	/** Creates the certificate of the host, validated by the authorization of the same name. */
	createCertificate(request: HostResourceRequest, signal?: AbortSignal): Promise<void>
	getMapEntry(name: string, signal?: AbortSignal): Promise<CertificateMapEntry | null>
	/** Creates the map's entry of the host, which serves the certificate of the same name. */
	createMapEntry(request: HostResourceRequest, signal?: AbortSignal): Promise<void>
}

const ISSUE = /^[A-Z][A-Z_]{0,39}$/
const UNSPECIFIED = /_UNSPECIFIED$/
const RECORD_NAME = /^[A-Za-z0-9_](?:[A-Za-z0-9_.-]{0,251}[A-Za-z0-9])?\.?$/
const RECORD_VALUE = /^[A-Za-z0-9_](?:[A-Za-z0-9_.-]{0,125}[A-Za-z0-9])?\.?$/
const LABEL = /^[a-z][a-z0-9_-]{0,62}$/
const LABEL_VALUE = /^[a-z0-9_-]{1,63}$/

const labels = z.record(z.string(), z.string()).optional()
const authorizationSchema = z.object({
	domain: z.string(),
	labels,
	dnsResourceRecord: z.object({
		// Shown to the operator, who writes it into DNS: any other type or form is an answer this client does not know.
		name: z.string().regex(RECORD_NAME),
		type: z.literal('CNAME'),
		data: z.string().regex(RECORD_VALUE),
	}).optional(),
})
const certificateSchema = z.object({
	labels,
	managed: z.object({
		domains: z.array(z.string()).length(1),
		state: z.enum(['PROVISIONING', 'ACTIVE', 'FAILED']),
		provisioningIssue: z.object({ reason: z.string().optional() }).optional(),
		authorizationAttemptInfo: z.array(z.object({ failureReason: z.string().optional() })).optional(),
	}),
})
const mapEntrySchema = z.object({
	hostname: z.string(),
	labels,
	certificates: z.array(z.string()).optional(),
	state: z.enum(['ACTIVE', 'PENDING']),
})

const CERTIFICATE_STATES = { PROVISIONING: 'provisioning', ACTIVE: 'active', FAILED: 'failed' } as const satisfies Readonly<
	Record<string, CertificateState>
>

/** Refuses a value of another form before anything is sent, naming the argument only. */
function refuse(what: string): never {
	throw new Error(`Certificate Manager: ${what} is not one this provider sends`)
}

/** The first of `reasons` that says something, in the form of Google's own words. */
function issueOf(reasons: readonly (string | undefined)[]): string | null {
	return reasons.find((reason) => reason !== undefined && ISSUE.test(reason) && !UNSPECIFIED.test(reason)) ?? null
}

/** Certificate Manager in `projectId`, its map entries in the installation's map `certificateMap`. */
export function certificateManagerClient(
	options: GoogleClientOptions,
	{ projectId, certificateMap }: { readonly projectId: string; readonly certificateMap: string },
): CertificateManagerClient {
	if (!PROJECT_ID.test(projectId)) refuse('the project')
	if (!CERTIFICATE_RESOURCE.test(certificateMap)) refuse('the certificate map')
	const google = googleClient(options)
	const location = ['projects', projectId, 'locations', 'global'] as const
	const authorizations = [...location, 'dnsAuthorizations']
	const certificates = [...location, 'certificates']
	const mapEntries = [...location, 'certificateMaps', certificateMap, 'certificateMapEntries']
	const nameOf = (name: string): string => (CERTIFICATE_RESOURCE.test(name) ? name : refuse('the name'))
	const resourceOf = (collection: readonly string[], name: string): string => [...collection, nameOf(name)].join('/')

	const read = async <T>(operation: string, collection: readonly string[], name: string, answer: z.ZodType<T>, signal?: AbortSignal) => {
		const request = { method: 'GET', service: 'certificateManager', path: [...collection, nameOf(name)] } as const satisfies GoogleRequest
		try {
			return await google.call(operation, request, answer, signal)
		} catch (error) {
			if (isNotFound(error)) return null
			throw error
		}
	}

	const create = async (
		operation: string,
		collection: readonly string[],
		idParameter: string,
		request: HostResourceRequest,
		fields: Readonly<Record<string, unknown>>,
		signal?: AbortSignal,
	): Promise<void> => {
		if (!HOST.test(request.host)) refuse('the host')
		if (!Object.entries(request.labels).every(([key, value]) => LABEL.test(key) && LABEL_VALUE.test(value))) refuse('a label')
		const sent = {
			method: 'POST',
			service: 'certificateManager',
			path: collection,
			query: [[idParameter, nameOf(request.name)]],
			body: { labels: request.labels, ...fields },
		} as const satisfies GoogleRequest
		try {
			await google.call(operation, sent, z.object({}), signal)
		} catch (error) {
			if (!(error instanceof GoogleError) || error.status !== 409) throw error
		}
	}

	return {
		async getAuthorization(name, signal) {
			const found = await read('CertificateManager.GetDnsAuthorization', authorizations, name, authorizationSchema, signal)
			if (found === null) return null
			const { domain, labels, dnsResourceRecord: record } = found
			return { host: domain, labels: labels ?? {}, record: record === undefined ? null : { name: record.name, value: record.data } }
		},

		createAuthorization: (request, signal) =>
			create('CertificateManager.CreateDnsAuthorization', authorizations, 'dnsAuthorizationId', request, {
				domain: request.host,
				type: 'PER_PROJECT_RECORD',
			}, signal),

		async getCertificate(name, signal) {
			const found = await read('CertificateManager.GetCertificate', certificates, name, certificateSchema, signal)
			if (found === null) return null
			const { managed } = found
			const attempts = managed.authorizationAttemptInfo ?? []
			return {
				host: managed.domains[0] ?? '',
				labels: found.labels ?? {},
				state: CERTIFICATE_STATES[managed.state],
				// The attempt's own reason first: it says what to change, the issue only that something is wrong.
				issue: issueOf([...attempts.map(({ failureReason }) => failureReason), managed.provisioningIssue?.reason]),
			}
		},

		createCertificate: (request, signal) =>
			create('CertificateManager.CreateCertificate', certificates, 'certificateId', request, {
				managed: { domains: [request.host], dnsAuthorizations: [resourceOf(authorizations, request.name)] },
			}, signal),

		async getMapEntry(name, signal) {
			const found = await read('CertificateManager.GetCertificateMapEntry', mapEntries, name, mapEntrySchema, signal)
			if (found === null) return null
			return {
				host: found.hostname,
				labels: found.labels ?? {},
				// The name alone: Google may write the project by its number.
				certificates: (found.certificates ?? []).map((certificate) => certificate.slice(certificate.lastIndexOf('/') + 1)),
				active: found.state === 'ACTIVE',
			}
		},

		createMapEntry: (request, signal) =>
			create('CertificateManager.CreateCertificateMapEntry', mapEntries, 'certificateMapEntryId', request, {
				hostname: request.host,
				certificates: [resourceOf(certificates, request.name)],
			}, signal),
	}
}
