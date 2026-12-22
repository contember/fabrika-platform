// @fabrika/kubernetes: what Fabrika drives of Kubernetes, neutral of any cloud (ADR-0101). The Google Cloud provider
// runs on it first; an EKS or AKS provider would reuse it: the in-cluster client and its credentials, the renderers of
// the objects Fabrika writes, and the rollout's reading and its revert. `@fabrika/kubernetes/testing` is the fake API
// server and the controllers a test plays. Private while one provider uses it.

export {
	answerPath,
	FABRIKA_FIELD_MANAGER,
	isAlreadyExists,
	isConflict,
	isNotFound,
	KUBERNETES_CALL_TIMEOUT_MS,
	KUBERNETES_MAX_ANSWER_BYTES,
	type KubernetesAddress,
	type KubernetesAnswer,
	type KubernetesClient,
	kubernetesClient,
	type KubernetesClientOptions,
	KubernetesError,
	kubernetesPath,
	type KubernetesRequest,
} from './client'
export { isKubernetesName, KUBERNETES_NAME } from './names'
export {
	allowIngressPolicy,
	type ContainerInput,
	denyIngressPolicy,
	type DeploymentInput,
	deploymentObject,
	type EnvVar,
	type HttpProbe,
	jobObject,
	namespaceObject,
	secretObject,
	serviceObject,
} from './objects'
export {
	apiServerOrigin,
	inClusterCredentials,
	type InClusterOptions,
	type KubernetesCredentials,
	SERVICE_ACCOUNT_CA_PATH,
	SERVICE_ACCOUNT_TOKEN_PATH,
	SERVICE_HOST_VARIABLE,
	SERVICE_PORT_VARIABLE,
} from './service-account'
export {
	type Applied,
	applyObject,
	createObject,
	deleteObject,
	type Deployment,
	deploymentAddress,
	deploymentRevision,
	type Job,
	jobAddress,
	jobState,
	listIdentities,
	networkPolicyAddress,
	type ObjectIdentity,
	readDeployment,
	readIdentity,
	readJob,
	replicaSetAddress,
	revertDeployment,
	REVISION_ANNOTATION,
	type RolloutState,
	rolloutState,
	secretAddress,
	serviceAddress,
	templateAnnotation,
	unmentionedNames,
} from './workloads'
