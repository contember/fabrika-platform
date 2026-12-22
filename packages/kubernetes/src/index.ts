// @fabrika/kubernetes: what Fabrika drives of Kubernetes, neutral of any cloud (ADR-0101). The Google Cloud provider
// runs on it first; an EKS or AKS provider would reuse it. This release holds the name forms; the in-cluster client,
// the renderers, the rollout and its revert, and the fake API server follow. Private while one provider uses it.

export { isKubernetesName, KUBERNETES_NAME } from './names'
