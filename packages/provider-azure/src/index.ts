// @fabrika/provider-azure: the Azure provider bundle (Container Apps), under construction. This release holds the
// authoring config and the codecs of what Control persists; the clients, the build and the deploy follow
// (docs/ideas/azure-provider.md, "The checklist"). The package stays private until it can deploy.

export { type AzureAppConfig, type AzureAuthoredAppConfig, defineApp, isAzureAppConfig } from './authoring'
export {
	AZURE_APP_ARTIFACT_VERSION,
	AZURE_PROVIDER,
	type AzureAppArtifact,
	azureAppArtifactCodec,
	type AzureAppTarget,
	azureAppTargetCodec,
	type AzureNamespaceSizing,
	type AzureNamespaceTarget,
	azureNamespaceTargetCodec,
	type AzureRunCheckpoint,
	azureRunCheckpointCodec,
} from './codecs'
