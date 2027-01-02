// @fabrika/app/testing — test helpers with no test-runner dependency: the contract application test kit.

import { refuseInProduction } from '@fabrika/db/production'

refuseInProduction('@fabrika/app/testing')
export type { IamMemberChangesRpc, IamMembershipRpc, IamSignOutRpc } from '@fabrika/auth-core'
export { type MemoryEmail, MemoryEmailSender, type MemoryHandoff } from '@fabrika/email/memory'
export type { FileScanner } from '../files/scan'
export type { ChallengeFetch } from '../implement/challenge'
export type { HandlerErrorSink } from '../implement/failures'
export type { JwksFetch } from '../implement/issuers'
export { mailKeyPrefix, type MailKeyScope, transportMailKey } from '../jobs/mail'
export type {
	LabelledTestCaller,
	LinkTestCaller,
	PersonTestCaller,
	TestCaller,
	TestCallerKind,
	TestCallerOptions,
	TestCallerTerminal,
	TestGrant,
	TestLink,
	TestScope,
	TestTerminal,
} from './caller'
export { passingChallenge } from './challenge'
export {
	DEV_OUTBOX_ORIGIN,
	type DevCronJob,
	type DevKit,
	devKit,
	type DevLink,
	type DevMail,
	type DevOutboxMessage,
	type DevOutside,
	type DevPersona,
	type DevScopeValue,
	type DevSeed,
	type DevSeedResult,
} from './dev'
export {
	type JobName,
	type KickedRuns,
	TEST_ENVIRONMENT,
	TEST_ISSUER,
	TEST_PUSH_KEY,
	type TestAgentGrant,
	type TestAgentGrantOptions,
	type TestConnection,
	type TestKit,
	testKit,
	type TestKitOptions,
} from './kit'
export type { TestLive, TestLiveEnd, TestLivePage, TestLivePoll } from './live'
export type { SentInvitation, TestMembership, TestSignOuts } from './membership'
export { statusOf } from './status'
export type { TestIdentification, TestIdentificationState } from './terminals'
