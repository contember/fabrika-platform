export { parseProxyArtifactProof, PROXY_ARTIFACT_MAX_BYTES, PROXY_ARTIFACT_PATH } from '@fabrika/proxy-contract'
export {
	asAppVersionStatus,
	createZeropsApi,
	waitForProcess,
	ZEROPS_ACTIVE,
	ZEROPS_API_BASE,
	ZEROPS_PROCESS_FINISHED,
	ZEROPS_PROCESS_TERMINAL,
	ZEROPS_SERVICE_NOT_HTTP,
	ZEROPS_TERMINAL,
	ZeropsApiError,
	type ZeropsServiceEnvProcessApi,
	type ZeropsServiceEnvUpdateProcessApi,
	type ZeropsServiceEnvWriteProcess,
} from './api'
export type {
	FetchLike,
	ZeropsApi,
	ZeropsApiOptions,
	ZeropsAppVersion,
	ZeropsAppVersionStatus,
	ZeropsAppVersionUpload,
	ZeropsImportedService,
	ZeropsImportResult,
	ZeropsIntegrationToken,
	ZeropsLogAccess,
	ZeropsLogLine,
	ZeropsProcess,
	ZeropsProject,
	ZeropsProjectMode,
	ZeropsProjectStatus,
	ZeropsRoleCode,
	ZeropsService,
	ZeropsServiceEnv,
	ZeropsServiceStatus,
	ZeropsTokenProjectGrant,
} from './api'
export { defineApp, isZeropsAppConfig, useSharedPostgres, zeropsSharedServiceHostname, zeropsSharedServicePrefix } from './authoring'
export type { ZeropsAuthoredAppConfig } from './authoring'
export {
	createZeropsCandidateProbeHandler,
	createZeropsCandidateVerifier,
	parseZeropsCandidateEnrollment,
	parseZeropsCandidateIdentity,
	parseZeropsCandidateKernel,
	parseZeropsCandidateReceipt,
	ZEROPS_CANDIDATE_PROBE_PATH,
	zeropsCandidateProof,
} from './candidate-verifier'
export type {
	ZeropsCandidateEnrollment,
	ZeropsCandidateIdentity,
	ZeropsCandidateKernel,
	ZeropsCandidateProof,
	ZeropsCandidateReceipt,
	ZeropsCandidateRegistration,
	ZeropsCandidateRuntimeProbe,
	ZeropsPrivateProbeHttp,
} from './candidate-verifier'
export { parseZeropsCliArgs } from './cli-args'
export type { ZeropsCliArgs } from './cli-args'
export { zeropsTargetCodec } from './codec'
export { defaultSleep, defaultZeropsCollaborators } from './collaborators'
export type { Sleeper, ZeropsCollaboratorFactory, ZeropsCollaborators } from './collaborators'
export {
	assertZeropsInvariants,
	compileImport,
	compileImportYaml,
	compileProvisioningYaml,
	ENV_ISOLATION,
	OVERRIDE,
	renderImportYaml,
	renderYaml,
} from './compile'
export type { CompileInput, ZeropsImportDocument, ZeropsJsonImportDocument } from './compile'
export { createZeropsControlProvider, zeropsStoredTargetCodec } from './control'
export type { ZeropsBeforeDeploy, ZeropsBeforeDeployInput, ZeropsControlProviderOptions, ZeropsProviderExecutor, ZeropsStoredTarget } from './control'
export { type PreparedZeropsDescriptor, prepareZeropsDescriptor } from './descriptor'
export {
	assertFabrikaManifestCoordinates,
	compileFabrikaManifest,
	createZeropsArtifactSourceDescriptor,
	FABRIKA_MANIFEST_VERSION,
	manifestServiceHostnames,
	parseFabrikaManifest,
	renderFabrikaImportYaml,
	verifyZeropsArtifactSourceDescriptor,
	ZEROPS_SERVICE_HOSTNAME_PATTERN,
	ZEROPS_SOURCE_DESCRIPTOR_MAX_BYTES,
	zeropsArtifactCodec,
} from './manifest'
export type { FabrikaImportDocument, FabrikaManifest, ManifestExpectation, ZeropsArtifactSourceDescriptor } from './manifest'
export {
	compileZeropsNamespaceTopology,
	createZeropsNamespaceCapabilities,
	createZeropsNamespaceOperator,
	decodeZeropsNamespaceProxySource,
	ensureNamespaceProxyIam,
	runZeropsProxyAttempt,
	verifyZeropsNamespaceProxySource,
	ZEROPS_NAMESPACE_IAM_ISSUER_VARIABLE,
	ZEROPS_NAMESPACE_IAM_KEY_VARIABLE,
	ZEROPS_NAMESPACE_POSTGRES_HOSTNAME,
	ZEROPS_NAMESPACE_PROXY_HOSTNAME,
	ZEROPS_SHARED_POSTGRES_CONNECTION_STRING,
	zeropsNamespacePreset,
	zeropsNamespaceTargetCodec,
} from './namespace'
export type {
	NamespaceProxyIamInput,
	ZeropsNamespaceOperatorOptions,
	ZeropsNamespaceOptions,
	ZeropsNamespacePlanOptions,
	ZeropsNamespacePostgres,
	ZeropsNamespacePresetInput,
	ZeropsNamespaceProxyBuild,
	ZeropsNamespaceProxyDeployment,
	ZeropsNamespaceProxySource,
	ZeropsNamespacePublicAccess,
	ZeropsNamespaceTarget,
	ZeropsNamespaceTopology,
	ZeropsProxyAttemptApi,
	ZeropsProxyAttemptInput,
} from './namespace'
export { runZeropsNamespaceCommand } from './namespace-command'
export type { ZeropsNamespaceCommandDependencies } from './namespace-command'
export { createZeropsRuntimeProvisioningPort } from './namespace/runtime-allocation'
export type {
	ZeropsRuntimeAllocationInput,
	ZeropsRuntimeAllocationSession,
	ZeropsRuntimeAllocationStore,
	ZeropsRuntimeProvisioningOptions,
	ZeropsRuntimeProvisioningPort,
} from './namespace/runtime-allocation'
export { createZeropsRuntimePlacementFactory, createZeropsRuntimePreviewPlacementFactory } from './namespace/runtime-placement'
export type {
	ZeropsRuntimePlacementFactory,
	ZeropsRuntimePlacementOptions,
	ZeropsRuntimePlacementRun,
	ZeropsRuntimePlacementState,
	ZeropsRuntimePreviewRun,
	ZeropsRuntimeRoleSource,
	ZeropsRuntimeUploadInput,
	ZeropsRuntimeUploadPort,
	ZeropsRuntimeUploadReceipt,
	ZeropsTrustedRuntimeUploadReceipt,
} from './namespace/runtime-placement'
export { matchesRuntimeBase } from './namespace/runtime-placement-native'
export { buildZeropsPlan, resolveDeployHostname } from './plan'
export type { ZeropsJobSpec, ZeropsPlan, ZeropsStepKind } from './plan'
export { CANCELLED, createZeropsProvider, interpolateManifest, zeropsProvider } from './provider'
export type { ZeropsProvider } from './provider'
export {
	createZeropsRuntimeAllocationTemplateResolver,
	parseZeropsRuntimeAllocationInventoryBindings,
	parseZeropsRuntimeAllocationTemplate,
	parseZeropsRuntimeAllocationTemplates,
	parseZeropsRuntimeExecutionInventory,
	selectZeropsRuntimeAllocation,
	zeropsRuntimeAllocationTemplateSha256,
} from './runtime-allocation-template'
export type {
	ZeropsRecordedExecutionService,
	ZeropsRuntimeAllocationInventoryBinding,
	ZeropsRuntimeAllocationSelection,
	ZeropsRuntimeAllocationSelectorInput,
	ZeropsRuntimeAllocationTemplate,
	ZeropsRuntimeExecutionInventory,
	ZeropsRuntimeRoleTemplate,
} from './runtime-allocation-template'
export { zeropsRuntimeBootstrap } from './runtime-bootstrap'
export type { ZeropsRuntimeBootstrapType, ZeropsRuntimeBootstrapUpload } from './runtime-bootstrap'
export { readZeropsRuntimeRoleBuilds } from './runtime-build'
export type { ZeropsRuntimeRoleBuild } from './runtime-build'
export {
	finalizeZeropsRuntimePlacement,
	finalizeZeropsRuntimePreviewPlacement,
	parseZeropsRuntimeAllocationReceipt,
	parseZeropsRuntimeAllocationRequest,
	parseZeropsRuntimePreviewPlacementBinding,
	parseZeropsRuntimeRolePlacementBinding,
	parseZeropsRuntimeRoleSourceIdentity,
	zeropsRuntimeAllocationSha256,
	zeropsRuntimePlacementSourceIdentity,
	zeropsRuntimeRolesFromAllocation,
} from './runtime-placement'
export type { ZeropsRuntimeAllocationReceipt, ZeropsRuntimeAllocationRequest, ZeropsRuntimeAllocationRoles } from './runtime-placement'
export {
	assertZeropsRuntimeRoleManifest,
	assertZeropsRuntimeRoleServices,
	parseZeropsRuntimePlacementBinding,
	parseZeropsRuntimeRoles,
	planZeropsRuntimePlacement,
} from './runtime-placement'
export type {
	ZeropsRuntimePlacementBinding,
	ZeropsRuntimePlacementPlan,
	ZeropsRuntimePreviewPlacementBinding,
	ZeropsRuntimePreviewPlacementPlan,
	ZeropsRuntimeRecipient,
	ZeropsRuntimeRolePlacementBinding,
	ZeropsRuntimeRolePlacementPlan,
	ZeropsRuntimeRoles,
	ZeropsRuntimeRoleSourceIdentity,
	ZeropsRuntimeServiceConfiguration,
} from './runtime-placement'
export type * from './schema.generated'
export {
	buildZeropsSourceCancelRequest,
	buildZeropsSourceCancelResponse,
	buildZeropsSourceCredentialActivateRequestV2,
	buildZeropsSourceCredentialActivateResponseV2,
	buildZeropsSourceCredentialBundleV2,
	buildZeropsSourceCredentialStatusRequestV2,
	buildZeropsSourceCredentialStatusResponseV2,
	buildZeropsSourceErrorEnvelope,
	buildZeropsSourceInstallationsVerifyRequest,
	buildZeropsSourceInstallationsVerifyResponse,
	buildZeropsSourceResolveRequest,
	buildZeropsSourceResolveRequestV2,
	buildZeropsSourceResolveResponse,
	buildZeropsSourceResolveResponseV2,
	buildZeropsSourceUploadRequest,
	buildZeropsSourceUploadRequestV2,
	buildZeropsSourceUploadResponse,
	buildZeropsSourceUploadResponseV2,
	buildZeropsSourceWebhookConfigureRequest,
	buildZeropsSourceWebhookConfigureResponse,
	decodeZeropsSourceCancelRequest,
	decodeZeropsSourceCancelResponse,
	decodeZeropsSourceCredentialActivateRequestV2,
	decodeZeropsSourceCredentialActivateResponseV2,
	decodeZeropsSourceCredentialBundleV2,
	decodeZeropsSourceCredentialStatusRequestV2,
	decodeZeropsSourceCredentialStatusResponseV2,
	decodeZeropsSourceErrorEnvelope,
	decodeZeropsSourceInstallationsVerifyRequest,
	decodeZeropsSourceInstallationsVerifyResponse,
	decodeZeropsSourceResolveRequest,
	decodeZeropsSourceResolveRequestV2,
	decodeZeropsSourceResolveResponse,
	decodeZeropsSourceResolveResponseV2,
	decodeZeropsSourceUploadRequest,
	decodeZeropsSourceUploadRequestV2,
	decodeZeropsSourceUploadResponse,
	decodeZeropsSourceUploadResponseV2,
	decodeZeropsSourceWebhookConfigureRequest,
	decodeZeropsSourceWebhookConfigureResponse,
	isZeropsUploadDestination,
	normalizeZeropsSourceRepository,
	serializeZeropsSourceCredentialBundleV2,
	sha256ZeropsSourceCredentialBundleV2,
	ZEROPS_SOURCE_CANCEL_PATH,
	ZEROPS_SOURCE_CREDENTIAL_ACTIVATE_PATH_V2,
	ZEROPS_SOURCE_CREDENTIAL_BUNDLE_VERSION_V2,
	ZEROPS_SOURCE_CREDENTIAL_ENV_V2_PREFIX,
	ZEROPS_SOURCE_CREDENTIAL_STATUS_PATH_V2,
	ZEROPS_SOURCE_ERROR_CODES,
	ZEROPS_SOURCE_ERROR_STAGES,
	ZEROPS_SOURCE_INSTALLATIONS_VERIFY_PATH,
	ZEROPS_SOURCE_PROTOCOL_VERSION,
	ZEROPS_SOURCE_PROTOCOL_VERSION_V2,
	ZEROPS_SOURCE_RESOLVE_PATH,
	ZEROPS_SOURCE_RESOLVE_PATH_V2,
	ZEROPS_SOURCE_UPLOAD_PATH,
	ZEROPS_SOURCE_UPLOAD_PATH_V2,
	ZEROPS_SOURCE_WEBHOOK_CONFIGURE_PATH,
	zeropsSourceCredentialEnvV2,
} from './source'
export type {
	ZeropsSourceCancelInput,
	ZeropsSourceCancelRequestV1,
	ZeropsSourceCancelResponseV1,
	ZeropsSourceCancelResult,
	ZeropsSourceClient,
	ZeropsSourceClientV2,
	ZeropsSourceCredentialActivateInput,
	ZeropsSourceCredentialActivateRequestV2,
	ZeropsSourceCredentialActivateResponseV2,
	ZeropsSourceCredentialActiveStatusResponseV2,
	ZeropsSourceCredentialAnonymousStatusResponseV2,
	ZeropsSourceCredentialBundleV2,
	ZeropsSourceCredentialManager,
	ZeropsSourceCredentialManagerV2,
	ZeropsSourceCredentialStatusInput,
	ZeropsSourceCredentialStatusRequestV2,
	ZeropsSourceCredentialStatusResponseV2,
	ZeropsSourceDescriptor,
	ZeropsSourceErrorCode,
	ZeropsSourceErrorEnvelope,
	ZeropsSourceErrorStage,
	ZeropsSourceGitHubAppIdentityV1,
	ZeropsSourceInstallationScopeV1,
	ZeropsSourceInstallationsVerifyInput,
	ZeropsSourceInstallationsVerifyRequestV1,
	ZeropsSourceInstallationsVerifyResponseV1,
	ZeropsSourceInstallationVerificationV1,
	ZeropsSourcePrivateBindingV2,
	ZeropsSourceRepository,
	ZeropsSourceResolveInput,
	ZeropsSourceResolveInputV2,
	ZeropsSourceResolveRequestV1,
	ZeropsSourceResolveRequestV2,
	ZeropsSourceResolveResponseV1,
	ZeropsSourceResolveResponseV2,
	ZeropsSourceResolveResult,
	ZeropsSourceUploadInput,
	ZeropsSourceUploadInputV2,
	ZeropsSourceUploadRequestV1,
	ZeropsSourceUploadRequestV2,
	ZeropsSourceUploadResponseV1,
	ZeropsSourceUploadResponseV2,
	ZeropsSourceUploadResult,
	ZeropsSourceWebhookConfigureInput,
	ZeropsSourceWebhookConfigureRequestV1,
	ZeropsSourceWebhookConfigureResponseV1,
} from './source'
export { createZeropsSourceConnectionAdmin, SourceConnectionAdminError } from './source-connection'
export type {
	SourceConnectionActivateInput,
	SourceConnectionAdmin,
	SourceConnectionAdminErrorCode,
	SourceConnectionInspection,
	SourceConnectionStatus,
	SourceConnectionStatusInput,
	SourceConnectionZeropsApi,
	ZeropsSourceConnectionAdminOptions,
} from './source-connection'
export { parseZeropsTrustedEnvironment, parseZeropsTrustedEnvironmentContract, zeropsTrustedEnvironmentContract } from './trusted-environment'
export type {
	ZeropsFullTrustedRuntimeEnvironment,
	ZeropsTrustedEnvironment,
	ZeropsTrustedEnvironmentContract,
	ZeropsTrustedRuntimeEnvironment,
} from './trusted-environment'
export {
	decodeZeropsTrustedStartupManifest,
	parseZeropsCompiledCandidateProbe,
	parseZeropsRuntimeVersionAssignment,
	parseZeropsTrustedStartupManifest,
	ZEROPS_TRUSTED_STARTUP_MANIFEST_MAX_BYTES,
	ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH,
} from './trusted-startup'
export type {
	ZeropsCandidateHealth,
	ZeropsCompiledCandidateProbe,
	ZeropsRuntimeVersionAssignment,
	ZeropsTrustedStartupManifest,
} from './trusted-startup'
export type {
	ZeropsAppConfig,
	ZeropsCompilerOwnedProjectField,
	ZeropsCompilerOwnedServiceField,
	ZeropsDuration,
	ZeropsHealthCheckSpec,
	ZeropsNamespaceResourceRequirement,
	ZeropsProjectSpec,
	ZeropsProxySpec,
	ZeropsReadinessCheckSpec,
	ZeropsResourceContext,
	ZeropsRunState,
	ZeropsRuntimeSource,
	ZeropsRuntimeTarget,
	ZeropsServiceSpec,
	ZeropsSharedPostgresBinding,
	ZeropsSourceTarget,
	ZeropsYamlDeploySpec,
	ZeropsYamlRunSpec,
	ZeropsYamlSetupSpec,
	ZeropsYamlSpec,
} from './types'
