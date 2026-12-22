// @fabrika/provider-azure: the Azure provider bundle (Container Apps), under construction. This release holds the
// authoring config and the codecs of what Control persists; the clients, the build and the deploy follow
// (docs/ideas/azure-provider.md, "The checklist"). The package stays private until it can deploy.

export { type AzureAppConfig, type AzureAuthoredAppConfig, defineApp, isAzureAppConfig } from './authoring'
export {
	ACR_API_VERSION,
	type AcrArgument,
	type AcrClient,
	acrClient,
	type AcrDockerBuild,
	type AcrEncodedTask,
	type AcrImage,
	type AcrRun,
	type AcrRunRequest,
	type AcrRunState,
} from './azure/acr'
export { ARM_ORIGIN, type ArmClient, armClient, type ArmClientOptions, type ArmScope, AzureError } from './azure/arm'
export { type BlobContainersClient, blobContainersClient } from './azure/blob-containers'
export { BLOB_BLOCK_BYTES, type BlobBlockWriter, blobBlockWriter, type BlobBlockWriterOptions, isBlobUploadUrl } from './azure/blob-upload'
export {
	CONTAINER_APPS_API_VERSION,
	type ContainerApp,
	type ContainerAppsClient,
	containerAppsClient,
	type ContainerAppSpec,
	type ContainerEnv,
	type ContainerProbe,
	type ContainerSpec,
	type JobExecution,
	type JobExecutionOverride,
	type JobExecutionState,
	type JobSpec,
	type ProvisioningState,
	type Revision,
} from './azure/container-apps'
export {
	type ManagedEnvironment,
	type ManagedIdentity,
	type PlacementClient,
	placementClient,
	type PlacementState,
	type Subnet,
} from './azure/placement'
export { AZURE_BUILD_TASK, AZURE_BUILD_TASK_WITH_SECRET, type AzureBuildInput, azureBuildRun, azureImageTag } from './build'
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
export {
	AZURE_APP_CPU,
	AZURE_APP_REPLICAS,
	AZURE_SCAN_CPU,
	azureAppValues,
	type AzureControlClients,
	type AzureControlProviderOptions,
	type AzureSourcePort,
	type AzureSourceRepository,
	azureSourceRepository,
	checkAzureNamespaceTarget,
	createAzureControlProvider,
} from './control'
export {
	AZURE_DEPLOY_STEPS,
	azureDeploy,
	type AzureDeployClients,
	type AzureDeployInput,
	type AzureDeployResult,
	type AzureDeployStep,
	type AzureDeployStepId,
	type AzureSourceUpload,
} from './deploy'
export {
	AZURE_CHEAP_PRESET,
	azureNamespaceCapabilities,
	type AzureNamespaceClients,
	azureNamespaceFailure,
	type AzureNamespaceOptions,
	type AzureProvisionedTarget,
	type AzureProxySource,
	checkAzureProvisionedNamespace,
} from './namespace'
export type { AzureProxyIam } from './proxy-app'
export {
	type AzureEnvironmentFiles,
	azureEnvironmentFiles,
	type AzureEnvironmentResources,
	azureEnvironmentResources,
	azureImageReference,
	type AzureNamespaceResources,
	azureNamespaceResources,
	azureRevisionSuffix,
} from './resources'
export { AZURE_RUN_DEADLINE_MS, azureRunAttempt, type AzureRunAttemptInput, parseAzureCheckpoint, type RecordedCheckpoint } from './run-attempt'
export { AZURE_APPLICATION_PORT, azureSecretName, type AzureWorkloadInput, type AzureWorkloads, azureWorkloads } from './workloads'
