// @fabrika/provider-aws: the AWS provider bundle (ECS on Fargate), under construction. This release holds the
// authoring config and the codecs of what Control persists; the clients, the build and the deploy follow
// (docs/ideas/aws-provider.md, "The checklist"). The package stays private until it can deploy.

export { type AwsAppConfig, type AwsAuthoredAppConfig, defineApp, isAwsAppConfig } from './authoring'
export { parseLogRetentionDays } from './aws/logs'
export {
	AWS_APP_ARTIFACT_VERSION,
	AWS_PROVIDER,
	type AwsAppArtifact,
	awsAppArtifactCodec,
	type AwsAppTarget,
	awsAppTargetCodec,
	type AwsNamespaceSizing,
	type AwsNamespaceTarget,
	awsNamespaceTargetCodec,
	type AwsRunCheckpoint,
	awsRunCheckpointCodec,
} from './codecs'
export {
	AWS_KEPT_IMAGES,
	AWS_KEPT_SECRET_RUNS,
	AWS_TASK_CPU,
	AWS_TASK_MEMORY,
	type AwsControlClients,
	type AwsControlProviderOptions,
	type AwsEnvironmentResources,
	awsEnvironmentResources,
	type AwsExpiringCredentialSource,
	awsSecretParameter,
	type AwsSourcePort,
	type AwsSourceRepository,
	awsSourceRepository,
	awsTaskValues,
	createAwsControlProvider,
} from './control'
export {
	AWS_BUILD_IMAGE,
	AWS_LOG_RETENTION_DAYS,
	awsAppsPermissionsBoundary,
	type AwsEnvironmentStack,
	awsEnvironmentStack,
	type AwsEnvironmentStackOutputs,
	type AwsInstallationNetwork,
	checkInstallationNetwork,
	ensureEnvironmentStack,
	type EnsureEnvironmentStackInput,
} from './environment-stack'
export {
	AWS_CHEAP_PRESET,
	type AwsInstallationBalancer,
	awsNamespaceCapabilities,
	type AwsNamespaceOutputs,
	type AwsNamespaceResources,
	awsNamespaceResources,
	awsNamespaceStack,
	type AwsProxySource,
	checkInstallationBalancer,
} from './namespace'
export {
	AWS_PROXY_BUILD_FAILED,
	type AwsProxyBuildAttemptInput,
	type AwsProxyBuildClients,
	type AwsProxyBuildFollowClients,
	type AwsProxyBuildFollowed,
	type AwsProxyBuildFollowInput,
	awsProxyManifestFile,
	type AwsProxySourceUpload,
	followAwsProxyBuild,
	startAwsProxyBuild,
	withProxyPin,
} from './proxy-attempt'
export {
	AWS_PROXY_BUILD_IMAGE,
	AWS_PROXY_BUILDSPEC,
	AWS_PROXY_DOCKERFILE,
	AWS_PROXY_MANIFEST_PATH,
	type AwsProxyBuildInput,
	awsProxyBuildStart,
} from './proxy-build'
export { awsNamespaceMemberHosts, awsNamespaceProxyManifest, awsProxyUpstream } from './proxy-manifest'
export {
	AWS_PROXY_PENDING,
	AWS_PROXY_POLL_MS,
	AWS_PROXY_WAIT_MS,
	type AwsProxyClients,
	type AwsProxyRepublishContext,
	type AwsProxyRuntime,
	republishAwsProxy,
	withAwsProxyRepublish,
} from './proxy-republish'
export {
	AWS_PROXY_PORT,
	type AwsProxyIam,
	awsProxySecrets,
	type AwsProxyServiceClients,
	type AwsProxyServiceInput,
	awsProxyTaskDefinition,
	ensureAwsProxyService,
} from './proxy-service'
export { AWS_STACK_POLL_MS, AWS_STACK_TIMEOUT_MS, type AwsStack, ensureStack, type EnsureStackInput } from './stack'
