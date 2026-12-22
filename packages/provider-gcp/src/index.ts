// @fabrika/provider-gcp: the Google Cloud provider bundle (GKE Autopilot, ADR-0101), under construction. This release
// holds the authoring config and the codecs of what Control persists; the clients, the build and the deploy follow
// (docs/ideas/gcp-provider.md, "The checklist"). The package stays private until it can deploy.

export { defineApp, GCP_APP_ID_MAX, type GcpAppConfig, type GcpAuthoredAppConfig, isGcpAppConfig } from './authoring'
export {
	GCP_APP_ARTIFACT_VERSION,
	GCP_PROVIDER,
	type GcpAppArtifact,
	gcpAppArtifactCodec,
	type GcpAppTarget,
	gcpAppTargetCodec,
	type GcpNamespaceSizing,
	type GcpNamespaceTarget,
	gcpNamespaceTargetCodec,
	type GcpRunCheckpoint,
	gcpRunCheckpointCodec,
	isHealthPath,
} from './codecs'
