// The coordinates of a Google Cloud installation (ADR-0092 §3): where its project, network, cluster, image repository,
// buckets, balancer and Control's Kubernetes identity are. The OpenTofu module in `tofu/installation/` answers them as
// one envelope under one output, `fabrika_coordinates`. The envelope holds names and one public address, never a
// credential: no service account key exists, and Control's principal is a name.
//
// `platform install` and `upgrade` read it from the file its output was saved in, and give Control's container the
// `FABRIKA_GCP_*` variables of `gcpControlVariables`.

import { PLATFORM_SERVICES } from '@fabrika/installation-init'
import { isIPv4Block, isKubernetesName } from '@fabrika/kubernetes'
import { isIPv4 } from 'node:net'
import { z } from 'zod'
import {
	ARTIFACT_REPOSITORY,
	BUCKET,
	CERTIFICATE_RESOURCE,
	CLUSTER,
	IDENTITY_POOL,
	PROJECT_ID,
	REGION,
	SECRET_NAME,
	SERVICE_ACCOUNT,
	SQL_INSTANCE,
	VPC_NETWORK,
} from '../google/forms'

export const GCP_COORDINATES_VERSION = 1
/** The output the OpenTofu module answers (ADR-0092 §3). */
export const GCP_COORDINATES_OUTPUT = 'fabrika_coordinates'
/** The installation's Gateway, in the platform's own Kubernetes namespace (`cluster.ts`). */
export const GCP_GATEWAY_NAME = 'public'

export interface GcpCoordinates {
	readonly projectId: string
	readonly region: string
	/** The VPC network the namespaces' databases are reached from. */
	readonly network: string
	readonly cluster: string
	/** The Artifact Registry repository of every image. */
	readonly repository: string
	/** The account every image build runs as. */
	readonly buildServiceAccount: string
	readonly sourcesBucket: string
	readonly buildLogsBucket: string
	/** Control's own bucket, of its runs' logs, and Operations' own. */
	readonly runLogsBucket: string
	readonly operationsBucket: string
	/** The Cloud SQL instance of the platform's own database. Its host is Google's to say, so whoever connects asks. */
	readonly databaseInstance: string
	/** The IPv4 block every database's endpoint is in, the platform's and the namespaces'. Applications are kept out of it. */
	readonly databaseRange: string
	/** The secret in Secret Manager that holds the installation's credentials (`platform-credentials.ts`): its name alone. */
	readonly credentialsSecret: string
	readonly certificateMap: string
	/** The balancer's reserved address: its name, which the Gateway takes it by, and the address itself. And its TLS policy. */
	readonly balancer: { readonly name: string; readonly address: string; readonly sslPolicy: string }
	/** The Kubernetes service account Google's roles are granted to: Control's pods run as it, in this namespace. */
	readonly control: { readonly namespace: string; readonly serviceAccount: string }
	/** The account the sidecar's workflow upgrades as, and the pool its GitHub tokens come in through (`init.ts`). */
	readonly deployer: { readonly serviceAccount: string; readonly identityPool: string }
}

/** What an application namespace's Kubernetes namespace and database instance start with (`resources.ts`). */
const APPLICATION_NAMESPACE = /^n[0-9]/
/** The accounts of other pods in the platform's namespace: one that is Control's too would give them Control's rights. */
const OTHER_ACCOUNTS: readonly string[] = ['default', ...PLATFORM_SERVICES.filter((service) => service !== 'control')]

const envelopeSchema = z.object({
	provider: z.literal('gcp'),
	version: z.literal(GCP_COORDINATES_VERSION),
	payload: z.object({
		projectId: z.string().regex(PROJECT_ID),
		region: z.string().regex(REGION),
		network: z.string().regex(VPC_NETWORK),
		cluster: z.string().regex(CLUSTER),
		repository: z.string().regex(ARTIFACT_REPOSITORY),
		buildServiceAccount: z.string().regex(SERVICE_ACCOUNT),
		sourcesBucket: z.string().regex(BUCKET),
		buildLogsBucket: z.string().regex(BUCKET),
		runLogsBucket: z.string().regex(BUCKET),
		operationsBucket: z.string().regex(BUCKET),
		databaseInstance: z.string().regex(SQL_INSTANCE).refine((name) => !APPLICATION_NAMESPACE.test(name)),
		databaseRange: z.string().refine(isIPv4Block),
		credentialsSecret: z.string().regex(SECRET_NAME),
		certificateMap: z.string().regex(CERTIFICATE_RESOURCE),
		// The address's and the policy's name have the form of every Compute Engine resource's.
		balancer: z.object({ name: z.string().regex(VPC_NETWORK), address: z.string().refine(isIPv4), sslPolicy: z.string().regex(VPC_NETWORK) }).strict(),
		control: z.object({
			namespace: z.string().refine((name) => isKubernetesName(name) && !APPLICATION_NAMESPACE.test(name)),
			serviceAccount: z.string().refine((name) => isKubernetesName(name) && !OTHER_ACCOUNTS.includes(name)),
		}).strict(),
		deployer: z.object({ serviceAccount: z.string().regex(SERVICE_ACCOUNT), identityPool: z.string().regex(IDENTITY_POOL) }).strict(),
	}).strict(),
}).strict()

/** The fields a refused envelope fails on, never their values: the coordinates came from outside fabrika. */
function refusedFields(error: z.ZodError): string {
	return [...new Set(error.issues.map((issue) => issue.path.join('.') || '(the envelope)'))].join(', ')
}

/**
 * Reads a coordinates envelope strictly: another provider, another version, a missing or an extra field fails, and so
 * do one bucket named twice, because each is open to others, and an account of another project than the payload's.
 */
export function parseGcpCoordinates(value: unknown): GcpCoordinates {
	const parsed = envelopeSchema.safeParse(value)
	if (!parsed.success) throw new Error(`gcp: the coordinates are refused at ${refusedFields(parsed.error)}`)
	const payload = parsed.data.payload
	const buckets = [payload.sourcesBucket, payload.buildLogsBucket, payload.runLogsBucket, payload.operationsBucket]
	for (const [index, field] of ['sourcesBucket', 'buildLogsBucket', 'runLogsBucket', 'operationsBucket'].entries()) {
		if (buckets.indexOf(buckets[index] ?? '') !== index) {
			throw new Error(`gcp: the coordinates are refused at payload.${field}: it is another field's bucket too`)
		}
	}
	const accounts = { buildServiceAccount: payload.buildServiceAccount, 'deployer.serviceAccount': payload.deployer.serviceAccount }
	for (const [field, account] of Object.entries(accounts)) {
		if (!account.endsWith(`@${payload.projectId}.iam.gserviceaccount.com`)) {
			throw new Error(`gcp: the coordinates are refused at payload.${field}: it is not an account of the project`)
		}
	}
	// Every application's build runs as the build account, and the deployer is the cluster's administrator.
	if (payload.deployer.serviceAccount === payload.buildServiceAccount) {
		throw new Error("gcp: the coordinates are refused at payload.deployer.serviceAccount: it is the builds' account too")
	}
	return payload
}

/** One output as `tofu output -json` prints it. A field a later OpenTofu adds is ignored. */
const printedOutputSchema = z.object({ sensitive: z.boolean(), value: z.unknown() })

/**
 * The coordinates in what `tofu output -json` printed: the `fabrika_coordinates` output alone, the others ignored. A
 * sensitive output is refused, because the command prints its value in clear and coordinates never carry a secret.
 */
export function readGcpCoordinates(printed: string): GcpCoordinates {
	let document: unknown
	try {
		document = JSON.parse(printed)
	} catch {
		throw new Error('gcp: the outputs are not JSON')
	}
	if (typeof document !== 'object' || document === null || !Object.hasOwn(document, GCP_COORDINATES_OUTPUT)) {
		throw new Error(`gcp: the outputs have no ${GCP_COORDINATES_OUTPUT}`)
	}
	const output = printedOutputSchema.safeParse(Reflect.get(document, GCP_COORDINATES_OUTPUT))
	if (!output.success) throw new Error(`gcp: the ${GCP_COORDINATES_OUTPUT} output is not one tofu printed`)
	if (output.data.sensitive) {
		throw new Error(`gcp: the ${GCP_COORDINATES_OUTPUT} output is sensitive; coordinates hold no secret, so mark it not sensitive`)
	}
	return parseGcpCoordinates(output.data.value)
}

/**
 * The variables of Control's container that the coordinates name (`packages/control/src/gcp/provider.ts`). The rest are
 * the release's (the base image, the proxy's source), the operator's (the hosts) and secrets.
 */
export function gcpControlVariables(coordinates: GcpCoordinates): Readonly<Record<string, string>> {
	return {
		FABRIKA_GCP_PROJECT_ID: coordinates.projectId,
		FABRIKA_GCP_REGION: coordinates.region,
		FABRIKA_GCP_NETWORK: coordinates.network,
		FABRIKA_GCP_DATABASE_RANGE: coordinates.databaseRange,
		FABRIKA_GCP_CLUSTER: coordinates.cluster,
		FABRIKA_GCP_REPOSITORY: coordinates.repository,
		FABRIKA_GCP_BUILD_SERVICE_ACCOUNT: coordinates.buildServiceAccount,
		FABRIKA_GCP_SOURCES_BUCKET: coordinates.sourcesBucket,
		FABRIKA_GCP_BUILD_LOGS_BUCKET: coordinates.buildLogsBucket,
		FABRIKA_GCP_CERTIFICATE_MAP: coordinates.certificateMap,
		FABRIKA_GCP_BALANCER_ADDRESS: coordinates.balancer.address,
		FABRIKA_GCP_GATEWAY: `${coordinates.control.namespace}/${GCP_GATEWAY_NAME}`,
		FABRIKA_GCP_CONTROL_SERVICE_ACCOUNT: `${coordinates.control.namespace}/${coordinates.control.serviceAccount}`,
	}
}
