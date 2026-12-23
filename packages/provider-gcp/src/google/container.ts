// The one call of the GKE API the operator's command makes: where the cluster's API server answers from outside. The module
// gives the cluster no public address; its DNS endpoint, a name of Google's, admits whoever Google's IAM lets connect.
//
// The operator's bearer goes to that name, so it is taken in Google's own form alone.
//
// UNVERIFIED, from Google's published reference and never called: the answer's fields and the form of the name.

import { z } from 'zod'
import { CLUSTER, PROJECT_ID, REGION } from './forms'
import { googleClient, type GoogleClientOptions, isNotFound } from './rest'

/** `gke-<hash>-<project number>.<region>.gke.goog`. */
const DNS_ENDPOINT = /^gke-[a-z0-9-]{1,100}\.[a-z0-9-]{1,40}\.gke\.goog$/
const clusterSchema = z.object({
	controlPlaneEndpointsConfig: z.object({ dnsEndpointConfig: z.object({ endpoint: z.string().max(253).optional() }).optional() }).optional(),
})

/** The host of the DNS endpoint of `cluster`. */
export async function gkeDnsEndpoint(
	options: GoogleClientOptions,
	{ projectId, region, cluster }: { readonly projectId: string; readonly region: string; readonly cluster: string },
	signal?: AbortSignal,
): Promise<string> {
	if (!PROJECT_ID.test(projectId) || !REGION.test(region) || !CLUSTER.test(cluster)) throw new Error('GKE: the cluster is not one this provider names')
	const path = ['projects', projectId, 'locations', region, 'clusters', cluster]
	let answer: z.infer<typeof clusterSchema>
	try {
		answer = await googleClient(options).call('Container.GetCluster', { method: 'GET', service: 'container', path }, clusterSchema, signal)
	} catch (error) {
		if (isNotFound(error)) throw new Error(`gcp: there is no cluster ${cluster} in ${projectId}: apply the OpenTofu module first`)
		throw error
	}
	const endpoint = answer.controlPlaneEndpointsConfig?.dnsEndpointConfig?.endpoint ?? ''
	if (!DNS_ENDPOINT.test(endpoint)) throw new Error(`gcp: the cluster ${cluster} has no DNS endpoint, which this command reaches it by`)
	return endpoint
}
