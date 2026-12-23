// The Google Cloud installation's composition: Control's process in a pod authorizes every call to Google with a token
// of the service account the pod runs as, read from the metadata server (Workload Identity), and every call to the
// cluster with the pod's own Kubernetes token. It reads an application's repository through the unbound GitHub source,
// because the provider renders the build from the contract and binds no root file. No installation runs this yet, and
// the provider refuses every deploy but a dry run until the build's live check has passed (`GCP_BUILD_ISOLATION_CHECKED`
// in `@fabrika/provider-gcp`). Nothing here can turn that on, and no variable may.
//
// Variables:
// - `KUBERNETES_SERVICE_HOST` and `KUBERNETES_SERVICE_PORT`: set by Kubernetes in every container.
// - `FABRIKA_GCP_BASE_IMAGE`: the Bun image an application's build starts from, pinned by digest.
// - `FABRIKA_GCP_PROJECT_ID`, `FABRIKA_GCP_REGION`, `FABRIKA_GCP_CLUSTER` and `FABRIKA_GCP_REPOSITORY`: the
//   installation's project, region, GKE cluster and Artifact Registry repository, every environment's target. They are
//   Control's configuration, never a registrant's, because each aims Control's authorized calls.
// - `FABRIKA_GCP_BUILD_SERVICE_ACCOUNT`: the address of the account every image build runs as.
// - `FABRIKA_GCP_SOURCES_BUCKET` and `FABRIKA_GCP_BUILD_LOGS_BUCKET`: where the source archives and the builds' logs go,
//   two buckets of the installation.
// - `FABRIKA_GCP_PROXY_REPOSITORY` (an HTTPS GitHub URL) and `FABRIKA_GCP_PROXY_COMMIT_SHA` (a full commit): the
//   installation's release of the public platform repository, which a new namespace's proxy is pinned to (ADR-0045).
// - `FABRIKA_GCP_PROXY_IAM_URL` and `FABRIKA_GCP_PROXY_IAM_KEY`: the IAM every namespace's proxy asks, over https, and the
//   key IAM knows as the proxies'. The key is a credential: it reaches each proxy through its Kubernetes Secret alone.
// - `FABRIKA_GCP_BALANCER_ADDRESS`: the IPv4 address of the installation's balancer, which the proxies trust as a hop.
// - `FABRIKA_GCP_GATEWAY` (`<Kubernetes namespace>/<name>`): the installation's Gateway, which every application's route
//   attaches to.
// - `FABRIKA_GCP_CONTROL_SERVICE_ACCOUNT` (`<Kubernetes namespace>/<name>`): the service account this process's pod runs
//   as, which Control gives its rights in each namespace it makes.
// - `FABRIKA_GCP_CERTIFICATE_MAP`: the certificate map that balancer serves; each application's host gets an entry in it.
// - `FABRIKA_GCP_INSTALLATION_HOSTS` (comma-separated): the installation's own hosts, which no application is given.
// - `FABRIKA_GCP_NETWORK`: the installation's VPC network, by name, which a namespace's database is reached from.
// - `FABRIKA_GCP_DATABASE_RANGE` (an IPv4 block): where every database's endpoint is, the platform's own among them. An
//   application's pods are kept out of it, but for their own namespace's database.
// - `FABRIKA_GCP_DATABASE_KEY` (64 hexadecimal digits): what the passwords of the namespaces' databases are derived from.
//   A credential, and one that must never change while such a database lives.

import { inClusterCredentials } from '@fabrika/kubernetes'
import type { ControlProvider } from '@fabrika/provider-contract'
import { createGcpControlProvider, type GcpSourcePort, gcpSourceRepository, metadataTokens } from '@fabrika/provider-gcp'
import type { BunProviderComposition, GitHubSourceSeams } from '../bun/runtime'
import type { Env } from '../env'
import { gitHubAppClientFactory, vaultGitHubCredentials } from '../github/connections/credentials'
import { createUnboundGitHubSource } from '../github/source'
import type { CommitSource } from '../github/source/commit-files'
import { GCP_MAIL_REMEDY } from '../mail-transport'

const required = (source: Record<string, string | undefined>, name: string): string => {
	const value = source[name]
	if (value === undefined || value.trim() === '') throw new Error(`${name} is required by the Google Cloud provider`)
	return value.trim()
}

/** An object of the cluster as a variable names it: `<Kubernetes namespace>/<name>`. */
const namespaced = (source: Record<string, string | undefined>, name: string): { readonly namespace: string; readonly name: string } => {
	const [namespace = '', object = '', ...rest] = required(source, name).split('/')
	if (namespace === '' || object === '' || rest.length > 0) throw new Error(`${name} is not <Kubernetes namespace>/<name>`)
	return { namespace, name: object }
}

/**
 * Control's in-process source over the vault's GitHub keys. A source upload goes to the provider's part writer only,
 * so no URL is a destination.
 */
export function gcpGitHubSources(env: Env, seams: GitHubSourceSeams = {}): { readonly port: GcpSourcePort; readonly commits: CommitSource } {
	const source = createUnboundGitHubSource({
		credentials: vaultGitHubCredentials(env, { createClient: gitHubAppClientFactory(seams.githubAppFetch) }),
		isUploadDestination: () => false,
		...(seams.metadataFetch === undefined ? {} : { metadataFetch: seams.metadataFetch }),
		...(seams.downloadFetch === undefined ? {} : { downloadFetch: seams.downloadFetch }),
	})
	return { port: { resolve: (input) => source.resolve(input), upload: (input) => source.upload(input) }, commits: source.commits }
}

/** Compose the only provider available in the Google Cloud installation's process. */
export function gcpControlProvider(source: Record<string, string | undefined>, sourcePort: GcpSourcePort): ControlProvider {
	required(source, 'KUBERNETES_SERVICE_HOST')
	required(source, 'KUBERNETES_SERVICE_PORT')
	const cluster = inClusterCredentials({ environment: source })
	// Read here, not at the first call, so a process that names no API server fails at start.
	cluster.origin()
	return createGcpControlProvider({
		tokens: metadataTokens(),
		cluster,
		controlAccount: namespaced(source, 'FABRIKA_GCP_CONTROL_SERVICE_ACCOUNT'),
		baseImage: required(source, 'FABRIKA_GCP_BASE_IMAGE'),
		installation: {
			projectId: required(source, 'FABRIKA_GCP_PROJECT_ID'),
			region: required(source, 'FABRIKA_GCP_REGION'),
			cluster: required(source, 'FABRIKA_GCP_CLUSTER'),
			repository: required(source, 'FABRIKA_GCP_REPOSITORY'),
		},
		buildServiceAccount: required(source, 'FABRIKA_GCP_BUILD_SERVICE_ACCOUNT'),
		sourcesBucket: required(source, 'FABRIKA_GCP_SOURCES_BUCKET'),
		logsBucket: required(source, 'FABRIKA_GCP_BUILD_LOGS_BUCKET'),
		proxySource: {
			repository: gcpSourceRepository(required(source, 'FABRIKA_GCP_PROXY_REPOSITORY')),
			commitSha: required(source, 'FABRIKA_GCP_PROXY_COMMIT_SHA'),
		},
		proxyIam: {
			issuer: required(source, 'FABRIKA_GCP_PROXY_IAM_URL'),
			key: required(source, 'FABRIKA_GCP_PROXY_IAM_KEY'),
		},
		balancerAddress: required(source, 'FABRIKA_GCP_BALANCER_ADDRESS'),
		gateway: namespaced(source, 'FABRIKA_GCP_GATEWAY'),
		network: required(source, 'FABRIKA_GCP_NETWORK'),
		databaseKey: required(source, 'FABRIKA_GCP_DATABASE_KEY'),
		databaseRange: required(source, 'FABRIKA_GCP_DATABASE_RANGE'),
		certificateMap: required(source, 'FABRIKA_GCP_CERTIFICATE_MAP'),
		installationHosts: required(source, 'FABRIKA_GCP_INSTALLATION_HOSTS').split(',').map((host) => host.trim()),
		source: sourcePort,
	})
}

/** The Google Cloud installation's provider, over the in-process GitHub source, for the Bun host. */
export const gcpComposition: BunProviderComposition = {
	mailRemedy: GCP_MAIL_REMEDY,
	compose: (env, source, seams) => {
		const github = gcpGitHubSources(env, seams)
		return { provider: gcpControlProvider(source, github.port), commits: github.commits }
	},
}
