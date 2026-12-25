// @fabrika/app/contract — the contract of an application: the staged kit (`defineVocabulary`, `defineApp`, its
// groups), `defineContract`, `compileContract`, the artifact parser, and the IAM schema it compiles to. Browser-safe:
// no server runtime, no Node or Bun API.
export { contractArtifactSchema, isEncodedArtifact, parseContractArtifact, parseEncodedArtifact, schemaShapeSchema } from './artifact-schema'
export {
	type Attachment,
	attachment,
	type AttachmentBrand,
	type AttachmentMark,
	attachmentOf,
	type AttachmentOptions,
	attachmentOutput,
} from './attachment'
export { buildArtifact } from './build'
export { type CallerDeclaration, parseCallerDeclaration } from './caller'
export { deniedCaseRuledOutBy } from './capability-cases'
export { compileContract, describeContract } from './compile'
// The type compileContract answers, so an application's declaration can name it (TS2883 otherwise).
export type { ContractArtifact } from '@fabrika/auth-core'
export {
	type ConnectSnapshot,
	describeSnapshot,
	exportDescription,
	exportDescriptionSchema,
	incompatibleChanges,
	incompatibleMountChanges,
	parseExportDescription,
	type SnapshotProcedure,
} from './connect'
export type * from './context'
export * from './declaration'
export * from './defaults'
export * from './define'
export { type ClientInput, file, type FileBrand, type FileMark, fileOf, type FileRef, type FileSchema, type FileStatus } from './file'
export type * from './group'
export { withCaller } from './handled'
export * from './kit'
export type { LiveAnswerContext, LiveDeclaration, LiveField, LiveRead } from './live'
export { schemaFromContract } from './platform'
export { ContractError } from './problems'
export { type Redirect, redirect, type RedirectBrand, type RedirectMark, redirectOf, type RedirectOptions } from './redirect'
export { SNAPSHOT_DIRECTORY, type SnapshotNames, snapshotNames, snapshotSource } from './snapshot-source'
export {
	SIGNED_TOKEN_MAX_LENGTH,
	signedToken,
	type SignedTokenMark,
	signedTokenOf,
	type SignedTokenSchema,
	token,
	TOKEN_MAX_DAYS,
	type TokenOptions,
	type TokenPurpose,
	type TokenPurposes,
	type TokenSigning,
	type WithClaims,
} from './token'
export * from './vocabulary'
export { type WebhookBindings, WebhookSecret } from './webhook-binding'
