// A Certificate Manager in memory, for the tests of what uses its client; the client's own requests are tested against
// the fake Google APIs. A created resource can be read at once unless `state.slow`, a name is created once, and a
// certificate waits for its record until the test says otherwise.

import type {
	CertificateManagerClient,
	CertificateMapEntry,
	DnsAuthorization,
	HostResourceRequest,
	ManagedCertificate,
} from '../../google/certificate-manager'

export function fakeCertificates() {
	const authorizations = new Map<string, DnsAuthorization>()
	const certificates = new Map<string, ManagedCertificate>()
	const entries = new Map<string, CertificateMapEntry>()
	const creates: string[] = []
	/** `slow`: a create takes effect only once `settle` ran. `failure`: every call fails with it. */
	const state: { slow: boolean; failure: Error | null } = { slow: false, failure: null }
	const waiting: (() => void)[] = []
	/** The calls that fail, each by what it does, to which kind and under which name: `get certificate <name>`. */
	const failures = new Map<string, Error>()
	const calls: string[] = []
	const enter = (call: string): void => {
		calls.push(call)
		const failure = state.failure ?? failures.get(call)
		if (failure !== undefined) throw failure
	}

	const read = <T>(kind: string, resources: ReadonlyMap<string, T>) => async (name: string): Promise<T | null> => {
		enter(`get ${kind} ${name}`)
		return resources.get(name) ?? null
	}
	const create = <T>(kind: string, resources: Map<string, T>, make: (request: HostResourceRequest) => T) => async (request: HostResourceRequest) => {
		enter(`create ${kind} ${request.name}`)
		creates.push(`${kind} ${request.host}`)
		const store = (): void => {
			if (!resources.has(request.name)) resources.set(request.name, make(request))
		}
		if (state.slow) waiting.push(store)
		else store()
	}
	const client: CertificateManagerClient = {
		getAuthorization: read('authorization', authorizations),
		createAuthorization: create('authorization', authorizations, ({ host, labels }) => ({
			host,
			labels,
			record: { name: `_acme-challenge_abc.${host}.`, value: '1234.1.authorize.certificatemanager.goog.' },
		})),
		getCertificate: read('certificate', certificates),
		createCertificate: create<ManagedCertificate>(
			'certificate',
			certificates,
			({ host, labels }) => ({ host, labels, state: 'provisioning', issue: null }),
		),
		getMapEntry: read('entry', entries),
		createMapEntry: create('entry', entries, ({ name, host, labels }) => ({ host, labels, certificates: [name], active: true })),
	}
	return {
		client,
		authorizations,
		certificates,
		entries,
		creates,
		calls,
		failures,
		state,
		settle: () => {
			for (const store of waiting.splice(0)) store()
		},
	}
}
