// The kit `fabrika app dev` previews an application through, and the types of the seed module it runs first.

import type { RenderedMessage } from '@fabrika/auth-core'
import { EMAIL_DELIVERY_ERRORS, type EmailDeliveryErrorCode, type EmailDeliveryOutcome } from '@fabrika/email'
import type { MemoryHandoff } from '@fabrika/email/memory'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { AnyContract, DimensionOf } from '../contract/define'
import type { ContractImplementation } from '../implement/implement'
import { mailKeyPrefix } from '../jobs/mail'
import type { JobRunResult } from '../jobs/runner'
import { type CronSchedule, isDueAt, isEveryMinute, parseCron } from '../jobs/schedule'
import { BunLive, type LiveSocketData } from '../live/bun'
import { readLiveKeys } from '../live/grant'
import type { PersonTestCaller, TestCaller } from './caller'
import { passingChallenge, TURNSTILE_TEST_TOKEN } from './challenge'
import { bootTestKit, compiledOnce, type KickedRuns, type TestKit, type TestKitOptions } from './kit'
import type { SentInvitation, TestMembership } from './membership'

/** Someone the author clicks through the application as: a person the seed made with `dev.testCaller`. */
export interface DevPersona {
	/** Shown on the picker's card and in the toolbar, unique among the personas: `Petra`. */
	readonly name: string
	/** One short line of who this is: `Staff of the design workspace`. */
	readonly description?: string
	readonly caller: PersonTestCaller
}

/** A page a link holder opens: a link the seed issued through the application's own endpoint. */
export interface DevLink {
	readonly title: string
	readonly description?: string
	/** The URL the application answered, a path of its origin: `/s/#px_…`. */
	readonly url: string
}

/** A scope value the seed made, with the name a person knows it by: `{ value: 'w1', label: 'Design team' }`. */
export interface DevScopeValue {
	readonly value: string
	readonly label: string
}

/** What a seed answers; every part is optional. */
export interface DevSeedResult<C extends AnyContract> {
	readonly personas?: readonly DevPersona[]
	readonly links?: readonly DevLink[]
	/** The values of each dimension the seed made, which the picker offers for a membership role. */
	readonly scopes?: { readonly [D in DimensionOf<C>]?: readonly DevScopeValue[] }
}

/** The origin `fabrika app dev` captures every request to: an outside provider's stand-in, named by its path. */
export const DEV_OUTBOX_ORIGIN = 'https://outbox.invalid'

/** A request the application sent to `DEV_OUTBOX_ORIGIN` under `fabrika app dev`: its body, never its headers. */
export interface DevOutboxMessage {
	readonly id: number
	readonly method: string
	/** The path it was sent to: `/mail`. */
	readonly path: string
	readonly contentType: string | null
	readonly body: string
}

/** A message a job handed to the kit's mail stand-in, as `fabrika app dev` shows it. */
export interface DevMail {
	/** Its position among the handoffs, from 1. */
	readonly id: number
	/** When it was handed off, ISO 8601. */
	readonly at: string
	readonly to: string
	readonly subject: string
	readonly text: string
	readonly html: string | null
	readonly replyTo: string | null
	readonly fromName: string | null
	/** The idempotency key as the job passed it. */
	readonly key: string
	/** The key the transport got: `key` behind the application environment's prefix. */
	readonly transportKey: string
	readonly answer: 'accepted' | EmailDeliveryErrorCode
	readonly outcome: 'accepted' | EmailDeliveryOutcome
	/** Whether this handoff put the message in the inbox; a repeat under its key does not. */
	readonly delivered: boolean
}

/** What `fabrika app dev` stands in for outside the application, for the seed to read. */
export interface DevOutside {
	/** Every request sent to `DEV_OUTBOX_ORIGIN` so far, oldest first. */
	outbox(): readonly DevOutboxMessage[]
	/** Every message a job handed to the mail stand-in so far, oldest first. */
	mails(): readonly DevMail[]
}

/**
 * The default export of `dev/seed.ts`: it receives the application's test kit, the API its tests use, writes through the
 * endpoints, and answers who and what the picker offers. `outside` reads what the application sent to the dev outbox
 * and every message a job handed to the mail stand-in, oldest first.
 */
export type DevSeed<C extends AnyContract> = (dev: TestKit<C>, outside: DevOutside) => Promise<DevSeedResult<C>> | DevSeedResult<C>

/** A `c.cron` job of the contract and its schedule, for `fabrika app dev` to run it on. */
export interface DevCronJob {
	readonly name: string
	/** The schedule is due in every minute. */
	readonly everyMinute: boolean
	/** Whether the schedule is due in the UTC minute that holds `at`. */
	isDueAt(at: Date): boolean
	/**
	 * One run, as `kit.runJob` runs it, except that it waits for no kicked run, as a schedule does not: it is `skipped`
	 * while another run holds its lease. It ends early, as `stopped`, when `signal` aborts.
	 */
	run(signal: AbortSignal): Promise<JobRunResult>
}

export interface DevKit<C extends AnyContract> {
	readonly kit: TestKit<C>
	/** The contract's cron jobs; the framework's own file jobs are not among them. */
	cronJobs(): readonly DevCronJob[]
	readonly kicked: KickedRuns
	/** The person `value` is when this kit made it; `undefined` for any other value. */
	personOf(value: unknown): PersonTestCaller | undefined
	/** `caller` signs in again: after `ctx.signOuts` ended their session, the caller made for them would stay signed out for good. */
	signIn(caller: TestCaller): void
	/** The roles a caller of this kit holds now: its grants, with what the application assigned and revoked through IAM. */
	membershipsOf(caller: TestCaller): readonly TestMembership[]
	/** The invitation e-mails the stand-in IAM sent, in the order it first sent them. */
	invitations(): readonly SentInvitation[]
	/**
	 * The invitation e-mail the stand-in IAM sent for `invitationId`, as IAM writes it: in its `mailLocale`, from the
	 * application's `mail` template of that language or IAM's own wording, with `actionUrl` as its link and `appUrl` as
	 * the application's address (`{{appUrl}}`; without one, a template that names it is IAM's wording).
	 */
	invitationMail(invitationId: string, actionUrl: string, appUrl?: string | null): RenderedMessage | undefined
	/** Every message the application's jobs handed to the mail stand-in, oldest first; one refused before the handoff is absent. */
	mails(): readonly DevMail[]
	/** The hub of the live connections, of a contract that declares `realtime` (ADR-0105); `null` for any other. */
	readonly live: DevLive | null
}

/** The hub of the live connections in the process of `fabrika app dev`, whose server holds the sockets. */
export interface DevLive {
	readonly websocket: Bun.WebSocketHandler<LiveSocketData>
	/** The server the handshakes come to, once it listens; before, a page is told to try later. */
	serve(server: Bun.Server<LiveSocketData>): void
	/** What `answer` says to `request`; `undefined` when the request became a socket, which gets no response. */
	answer(request: Request, answer: () => Promise<Response>): Promise<Response | undefined>
	/** Sends every page to this server's successor. */
	stop(): Promise<void>
}

const isPerson = (caller: TestCaller): caller is PersonTestCaller => caller.kind === 'human' && caller.email !== null

/**
 * The test kit of `app` with its stand-in IAM, and what `fabrika app dev` shows of it. A challenge passes
 * (`passingChallenge`) unless `options.challengeFetch` answers it, and admits the test widget's token
 * (`TURNSTILE_TEST_TOKEN`) at every call; any other token is single use, as deployed.
 */
export function devKit<C extends AnyContract>(app: ContractImplementation<C>, options: Omit<TestKitOptions, 'membership'> = {}): DevKit<C> {
	const hub = app.contract.vocabulary.realtime === true ? devHub(compiledOnce(app).contract.digest) : null
	const { kit, standIn, callerOf, signIn, runScheduledJob, kicked } = bootTestKit(app, { challengeFetch: passingChallenge, ...options }, {
		repeatableChallengeToken: TURNSTILE_TEST_TOKEN,
		...(hub === null ? {} : { live: hub.port, liveKeys: hub.keys }),
	})
	if (standIn === null) {
		throw new Error('a kit without its own membership transport stands in for IAM')
	}
	return Object.freeze({
		kit,
		kicked,
		cronJobs: () =>
			Object.entries(kit.artifact.jobs).map(([name, job]): DevCronJob => {
				const schedule = scheduleOf(name, job.schedule)
				return {
					name,
					everyMinute: isEveryMinute(schedule),
					isDueAt: (at) => isDueAt(schedule, at),
					run: (signal) => runScheduledJob(name, { signal, quietSkip: true }),
				}
			}),
		personOf(value: unknown): PersonTestCaller | undefined {
			const caller = callerOf(value)
			return caller !== undefined && isPerson(caller) ? caller : undefined
		},
		signIn,
		membershipsOf: (caller: TestCaller) => standIn.membershipsOf(caller),
		invitations: () => standIn.invitations(),
		invitationMail: (invitationId: string, actionUrl: string, appUrl?: string | null) => standIn.invitationMail(invitationId, actionUrl, appUrl),
		mails: () => {
			const prefix = mailKeyPrefix(kit.mailKeyScope)
			return kit.mail.handoffs.map((handoff, index) => devMail(handoff, index + 1, prefix))
		},
		live: hub === null ? null : hub.live,
	})
}

function scheduleOf(job: string, expression: string): CronSchedule {
	const schedule = parseCron(expression)
	if (schedule === null) {
		throw new Error(`job '${job}' has a schedule boot refuses`)
	}
	return schedule
}

/** The hub of one server on one machine: a key that lives as long as it does, and no other process to hear. */
function devHub(contract: string): { readonly port: BunLive; readonly keys: string; readonly live: DevLive } {
	const text = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
	const problems: string[] = []
	const keys = readLiveKeys(text, contract, problems)
	if (keys === null) throw new Error(problems.join('; '))
	// The kit and its proxy answer copies of the request, and only the server's own becomes a socket.
	const held = new AsyncLocalStorage<Request>()
	const port = new BunLive({ keys, release: null, channel: null, held: () => held.getStore() })
	return {
		port,
		keys: text,
		live: {
			websocket: port.websocket,
			serve: (server) => port.serve(server),
			async answer(request, answer) {
				const response = await held.run(request, answer)
				return port.upgraded(request) ? undefined : response
			},
			stop: () => port.stop(),
		},
	}
}

function devMail(handoff: MemoryHandoff, id: number, prefix: string): DevMail {
	const { message, answer } = handoff
	const transportKey = message.idempotencyKey
	return {
		id,
		at: new Date(handoff.at).toISOString(),
		to: message.to,
		subject: message.subject,
		text: message.text,
		html: message.html ?? null,
		replyTo: message.replyTo ?? null,
		fromName: message.fromName ?? null,
		key: transportKey.startsWith(prefix) ? transportKey.slice(prefix.length) : transportKey,
		transportKey,
		answer,
		outcome: answer === 'accepted' ? 'accepted' : EMAIL_DELIVERY_ERRORS[answer].outcome,
		delivered: handoff.taken,
	}
}
