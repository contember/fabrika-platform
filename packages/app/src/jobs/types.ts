// The handler types of a contract's jobs: one handler per `c.cron` job under `handlers.jobs`, each with a context
// that reaches only the actions the job declares. A job has no request and no caller, so there is no `input`.

import type { MemberAccessState } from '@fabrika/auth-core'
import type { EmailDeliveryResult, EmailSenderCapabilities } from '@fabrika/email'
import type { CronJob, DimensionOf } from '../contract/define'
import type { FileRef } from '../contract/file'
import type { AppCapability, Ref, Within } from '../implement/capability'
import type { AppUrl } from '../implement/urls'

/** Who a job's writes are stamped with (`createdBy`): the job itself, never a person. */
export interface JobPrincipal {
	readonly kind: 'job'
	/** `job:<name>`. */
	readonly id: string
	readonly job: string
}

/**
 * What a job handler gets. A capability is minted for a declared action only when the token IAM signed for the job's
 * key at the start of the attempt carries it, with the job's `scope: 'app'`, and only while this attempt holds the
 * job's lease: a capability of another attempt is refused, and so is every write after the attempt timed out or lost
 * the lease.
 */
export interface JobContext<A extends string, D extends string> {
	readonly principal: JobPrincipal
	/** This attempt's id; it is also the holder of the job's lease. */
	readonly runId: string
	/** 1 for the first attempt, one more for each retry. */
	readonly attempt: number
	/** Aborted when the attempt times out or loses its lease. */
	readonly signal: AbortSignal
	/** Every value of `dimension`, for a declared action: what a list or an aggregate takes. */
	within<const Act extends A, const Dim extends D>(action: Act, dimension: Dim): Within<Dim, Act>
	/** One object of `dimension` for a declared action, located now: what a write takes. A missing object is NotFound. */
	ref<const Act extends A, const Dim extends D>(action: Act, dimension: Dim, id: string): Promise<Ref<Dim, Act>>
	/** A declared action, application-wide: what `ctx.db.app('<action>')` reads and writes the application tables with. */
	app<const Act extends A>(action: Act): AppCapability<Act>
	/** An absolute link to a procedure of this application: `ctx.url('api.mail.unsubscribe', { query: { t } })`. */
	readonly url: AppUrl
}

/** One message a job sends. The framework prefixes `idempotencyKey` before the transport sees it. */
export interface AppMailMessage {
	readonly to: string
	readonly subject: string
	readonly text: string
	readonly html?: string
	/** 1..200 visible ASCII characters, unique per message within this application environment. */
	readonly idempotencyKey: string
	readonly replyTo?: string
	readonly fromName?: string
	/**
	 * A one-click unsubscribe (RFC 8058): the transport writes `List-Unsubscribe` and `List-Unsubscribe-Post`. `url` is
	 * an `https:` link, usually `ctx.url` of a public procedure that verifies a signed token.
	 */
	readonly unsubscribe?: { readonly url: string }
	/**
	 * One message of a send to many recipients (a newsletter, an announcement), not a reply to what the recipient did.
	 * The transport sends it on the provider's channel for broadcast mail, which keeps it apart from sign-in links and
	 * receipts. It needs `unsubscribe`. A transport without `capabilities.broadcast` refuses it as `invalid_message`.
	 */
	readonly broadcast?: boolean
	/**
	 * Files the message carries: references this attempt holds and may read, as `ctx.files.open` takes them. Only a
	 * `live` file is sent; the bytes of all of them together stay within the transport's `maxAttachmentBytes`, and a
	 * transport without it refuses the message. The idempotency key covers the attachments.
	 */
	readonly attachments?: readonly FileRef[]
}

/** `ctx.mail` of a job that declares `mailer`. */
export interface AppMail {
	/**
	 * false where the installation has no mail transport (`FABRIKA_EMAIL_PROVIDER=none`, or a local one without any):
	 * every `send` fails `mail_not_configured`, outcome `not_sent`. An outbox then leaves its rows queued and spends no
	 * attempt; they leave on the first run after the operator adds a transport and the application is deployed again.
	 */
	readonly available: boolean
	/** What the transport promises: whether a repeat under one key is deduplicated, sync or queued acceptance. */
	readonly capabilities: EmailSenderCapabilities
	/**
	 * Hands one message to the transport. Rejects with `EmailDeliveryError`; its `outcome` says whether the message may
	 * have left. `signal` adds to the attempt's own `ctx.signal`, which always aborts the send.
	 */
	send(message: AppMailMessage, signal?: AbortSignal): Promise<EmailDeliveryResult>
	/** `mayRetryDelivery` over this transport: true only for an `EmailDeliveryError` that is safe to send again. */
	mayRetry(error: unknown): boolean
}

/** A change of one person's access to the application: by principal id, never a name or an address. */
export interface MemberChange {
	readonly principalId: string
	/**
	 * Where the access stands now, not what happened: `active` holds a role again, `no_access` holds none any more,
	 * `disabled` was disabled by an administrator, `erased` is a person IAM no longer knows.
	 */
	readonly state: MemberAccessState
	/** When it changed (ISO 8601, UTC). It names the change: the person's next one has a later time. */
	readonly changedAt: string
}

/** `ctx.memberChanges` of the job that declares `memberChanges: true`. */
export interface PendingMemberChanges {
	/**
	 * The changes the job has not marked handled, oldest first: at most `limit` (50 by default, 1 to 500). A person has one
	 * at most, the latest. With `includeInitial`, also everyone as they stood when first seen, who otherwise wait for
	 * nobody: what a job that sets something up for the people already there reads once.
	 */
	pending(options?: { readonly limit?: number; readonly includeInitial?: boolean }): Promise<readonly MemberChange[]>
}

/** `tx.memberChanges` of the same job, inside `ctx.transaction`. */
export interface HandledMemberChanges {
	/**
	 * Marks `change` handled, with everything else this transaction writes. `false`: it no longer waits, or the person
	 * changed again since it was read; then nothing is marked, and the newer change is read next. Until it is marked, the
	 * change is delivered again.
	 */
	done(change: MemberChange): Promise<boolean>
}

export type JobHandler<A extends string, D extends string> = (args: { readonly ctx: JobContext<A, D> }) => void | Promise<void>

type JobsOf<C> = C extends { readonly surface: { readonly jobs: infer J } } ? J : never

/** `{ jobs: { <name>: handler } }` for a contract that declares jobs, and nothing for one that declares none. */
export type JobHandlersOf<C> = [JobsOf<C>] extends [never] ? unknown : {
	readonly jobs: {
		readonly [K in keyof JobsOf<C>]: JobsOf<C>[K] extends CronJob<infer A> ? JobHandler<A, DimensionOf<C>> : never
	}
}
