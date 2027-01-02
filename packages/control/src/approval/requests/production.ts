// The request kinds this release serves (ADR-0083 §8): every direct write a protected environment's `secrets`,
// `variables`, `data` and `registry` modes judge, Control's own rows and the writes that reach the provider or the
// environment's object alike, an agent's grant and key, which IAM makes, and an environment's alerts and health checks,
// which Operations keeps.

import type { RequestKindRegistry } from './kind'
import { recoverDataOperationKind, resumeAppEnvKind, setBackupScheduleKind, startDataOperationKind, suspendAppEnvKind } from './kinds/data'
import { deleteAppEnvKind, deleteAppKind } from './kinds/deletions'
import { createGrantKind } from './kinds/grants'
import { provisionKeyKind } from './kinds/keys'
import { releaseMailKind, removeMailRuleKind, requeueMailKind, setMailRuleKind } from './kinds/mail'
import { adoptNamespaceKind, createNamespaceKind, updateNamespaceKind } from './kinds/namespaces'
import { removeChannelKind, removeHealthCheckKind, setAlertKind, setChannelKind, setHealthCheckKind } from './kinds/operations'
import { peopleKind } from './kinds/people'
import { policyKind } from './kinds/policies'
import { deletePolicyKind } from './kinds/policy-deletion'
import { registerAppKind } from './kinds/registration'
import { putEnvironmentKind, updateAppKind } from './kinds/registry'
import {
	deleteAppSecretKind,
	deleteVaultSecretKind,
	putAppSecretKind,
	rotateTokenKeyKind,
	rotateVaultSecretKind,
	setVaultSecretKind,
} from './kinds/secrets'
import { setupAppKind } from './kinds/setup'
import { setToolsKind } from './kinds/tools'
import { deleteAppVariableKind, putAppVariableKind } from './kinds/variables'

export const PRODUCTION_REQUEST_KINDS: RequestKindRegistry = new Map(
	[
		putAppSecretKind,
		deleteAppSecretKind,
		setVaultSecretKind,
		rotateVaultSecretKind,
		deleteVaultSecretKind,
		rotateTokenKeyKind,
		putAppVariableKind,
		deleteAppVariableKind,
		registerAppKind,
		setupAppKind,
		putEnvironmentKind,
		updateAppKind,
		setBackupScheduleKind,
		suspendAppEnvKind,
		resumeAppEnvKind,
		startDataOperationKind,
		recoverDataOperationKind,
		createGrantKind,
		peopleKind,
		policyKind,
		deletePolicyKind,
		deleteAppEnvKind,
		deleteAppKind,
		setToolsKind,
		createNamespaceKind,
		adoptNamespaceKind,
		updateNamespaceKind,
		setMailRuleKind,
		removeMailRuleKind,
		releaseMailKind,
		requeueMailKind,
		setAlertKind,
		setChannelKind,
		removeChannelKind,
		setHealthCheckKind,
		removeHealthCheckKind,
		provisionKeyKind,
	].map((kind) => [kind.kind, kind]),
)
