// @fabrika/kubernetes: what Fabrika drives of Kubernetes, neutral of any cloud (ADR-0101). The Google Cloud provider
// runs on it first; an EKS or AKS provider would reuse it. This release holds the in-cluster client and its
// credentials; the renderers, the rollout and its revert follow. `@fabrika/kubernetes/testing` is the fake API server.
// Private while one provider uses it.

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
	apiServerOrigin,
	inClusterCredentials,
	type InClusterOptions,
	type KubernetesCredentials,
	SERVICE_ACCOUNT_CA_PATH,
	SERVICE_ACCOUNT_TOKEN_PATH,
	SERVICE_HOST_VARIABLE,
	SERVICE_PORT_VARIABLE,
} from './service-account'
