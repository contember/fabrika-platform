// @fabrika/provider-gcp: the Google Cloud provider bundle (GKE Autopilot, ADR-0101), under construction. This release
// holds the authoring config, the codecs of what Control persists and a first `ControlProvider`, which deploys nothing
// before the build's live check; a namespace's proxy and the installation follow (docs/ideas/gcp-provider.md, "The
// checklist"). The package stays private until it can deploy.

export { type GoogleTokenSource, metadataTokens } from '@fabrika/platform-node/google-identity'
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
export {
	createGcpControlProvider,
	type GcpControlProviderOptions,
	type GcpSourcePort,
	type GcpSourceRepository,
	gcpSourceRepository,
} from './control'
