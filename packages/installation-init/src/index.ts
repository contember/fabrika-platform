export {
	ADMIN_ROLE_KEY,
	createIamAdminClient,
	type EnrollmentOutcome,
	ensureFirstAdministrator,
	type FirstAdministratorApi,
	type FirstAdministratorRequest,
	type FirstAdministratorResult,
	type IamAdminClient,
	type IamAdminConnection,
} from './admin'
export {
	AUTH_METHODS_FLAG,
	AUTH_METHODS_SYNTAX,
	type AuthMethods,
	checkedOidcIssuer,
	checkRequiredClaimsKept,
	EMAIL_SESSION_DAYS_VARIABLE,
	EMAIL_SIGN_IN_DEFAULTS,
	EMAIL_SIGN_IN_ENABLED_VARIABLE,
	EMAIL_SIGN_IN_FOR_VARIABLE,
	EMAIL_SIGN_IN_HELP,
	type EmailSignInSettings,
	emailSignInVariables,
	OIDC_CLIENT_ID_FLAG,
	OIDC_CLIENT_ID_INPUT,
	OIDC_CLIENT_SECRET_INPUT,
	OIDC_ISSUER_FLAG,
	OIDC_ISSUER_INPUT,
	OIDC_REQUIRED_CLAIMS_INPUT,
	type OidcClient,
	readAuthMethods,
	readInstallationAuthentication,
	readRequiredClaims,
	readRequiredClaimsRemoval,
	refuseFlags,
	REMOVE_OIDC_REQUIRED_CLAIMS_FLAG,
	requireMailForEmailSignIn,
} from './auth-methods'
export { CHECKOUT_FLAG, sidecarCheckoutDir } from './checkout'
export { type Confirmations, confirmations, UNATTENDED_FLAG } from './confirmations'
export { EMAIL_FLAGS, type InstallationEmail, readInstallationEmail } from './email'
export {
	configureEnvironment,
	type EnvironmentConfig,
	type EnvironmentEffects,
	environmentSecretNames,
	environmentVariables,
	type ExistingEnvironmentProtection,
	existingEnvironmentProtection,
	triggerPlatformWorkflow,
} from './environment'
export { ghRepoExists, hasGhCli } from './gh'
export {
	GITHUB_REPOSITORY,
	GITHUB_SUBJECT_CLAIMS,
	githubJobSubject,
	type GithubRepositoryIds,
	githubRepositoryIds,
	setGithubSubjectClaims,
} from './github-oidc'
export { type HttpsPlatformManifest, httpsPlatformManifest } from './https-manifest'
export { action, detail, fail, info, ok, step, url, warn } from './log'
export {
	type IamOAuthConfig,
	MCP_AUTHORING_VARIABLE,
	MCP_CLIENTS_VARIABLE,
	parseMcpAuthoring,
	platformIamOAuthConfig,
	refuseMcpClientsVariable,
} from './mcp'
export {
	type AddressOf,
	checkInstallationModel,
	checkProviderVariables,
	type ControlEntry,
	type GeneratedSecret,
	type ModelService,
	type ModelVariable,
	PLATFORM_HEALTH_PATH,
	PLATFORM_PROXY_HEALTH_PORT,
	PLATFORM_PROXY_PORT,
	PLATFORM_SERVICE_PORT,
	PLATFORM_SERVICES,
	type PlatformArtifact,
	type PlatformBucket,
	type PlatformDatabase,
	type PlatformInstallationModel,
	platformInstallationModel,
	type PlatformInstallationModelInput,
	privateAddress,
	type ScheduledJob,
	type ServicePort,
	staticEnvironment,
	type VariableCondition,
	variableKey,
} from './model'
export { type CommandEnv, describeArgument, readEnv, readFlag, requiredCredential, requiredSetting, setting, shellWord } from './options'
export { assertPinnedTag } from './pin'
export {
	IamUnreachableError,
	type PlatformAppRegistration,
	type RegisterPlatformApp,
	registerPlatformApp,
	registerPlatformApps,
	REISSUE_ENROLLMENT_FLAG,
	reportFirstAdministrator,
} from './platform-apps'
export { confirm } from './prompt'
export {
	branchProtectionCommand,
	DEPLOYMENT_BRANCH_POLICY,
	environmentPolicyCommand,
	environmentReviewerCommand,
	type GhAttempt,
	isPlanLimited,
	PLAN_LIMITED,
	probeSidecarBranchProtection,
	type ProtectionOutcome,
	protectSidecarBranch,
} from './protection'
export {
	type PlatformHosts,
	type PlatformOAuthApp,
	type PlatformOAuthResourceTemplate,
	platformOAuthResourceVerifiedBy,
	type PlatformOAuthScopeGrant,
	platformOAuthServed,
	type PlatformOAuthServedResource,
	platformOrigin,
	type PlatformProxyApp,
	platformProxyAppFor,
	type PlatformProxyComposition,
	type PlatformProxyManifest,
	type PlatformProxyManifestTemplate,
	type PlatformProxyPlacement,
	type PlatformProxyService,
	platformServiceTableDigest,
	resolvePlatformProxyManifest,
} from './proxy-manifest'
export { type CheckedOutRelease, checkedOutRelease, checkedOutTag } from './release'
export { type ReleaseArchive, releaseArchive } from './release-archive'
export {
	INITIAL_SCAFFOLD_COMMIT_MESSAGE,
	REFRESH_SCAFFOLD_COMMIT_MESSAGE,
	scaffoldSidecarRepository,
	type SidecarScaffoldEffects,
	type SidecarScaffoldInput,
	type SidecarScaffoldResult,
} from './scaffold'
export { generateInstallationSecrets, generateSigningKeys, generateVaultKey, type InstallationSecrets, randomPxKey, randomSecret } from './secrets'
export { checkedSecretsFilePath, renderSecretsFile, SECRETS_FILE_FLAG, SECRETS_FILE_VARIABLE, writeSecretsFile } from './secrets-file'
export {
	deployedServiceEnvironment,
	type DeployedServiceInput,
	deriveIamProxySecret,
	IAM_OAUTH_CONFIG_VARIABLE,
	IAM_OIDC_CLIENT_SECRET_VARIABLE,
	IAM_OIDC_REQUIRED_CLAIMS_VARIABLE,
	INSTALLATION_SECRET_VARIABLES,
	type InstallationAuthentication,
	installationServiceEnvironment,
	type InstallationServiceInput,
	OPERATIONS_OAUTH_RESOURCE_VARIABLE,
	type PlatformData,
	type PlatformPlacementInput,
	platformProxySessionOwner,
	type PlatformService,
	type PlatformServiceEnvironment,
	type PlatformStorage,
} from './service-environment'
export { attempt, capture, probe, run, type ShellAttempt, type ShellStep } from './shell'
export {
	FABRIKA_REF_FILE,
	materializeSidecar,
	readPinnedTag,
	renderSidecarTemplate,
	runSidecarInit,
	SIDECAR_FILES,
	SIDECAR_WORKFLOW_PATH,
	type SidecarFiles,
	type SidecarGithub,
	type SidecarInit,
} from './sidecar'
