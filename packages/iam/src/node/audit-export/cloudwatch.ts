// The CloudWatch Logs sink (ADR-0094): every exported line is one event of one log stream, which the installation
// creates in a log group of its own (the AWS runtime stack). Signed with `@fabrika/aws-signing`, no AWS SDK (ADR-0081).
//
// `PutLogEvents` has no idempotency key, so this sink alone cannot tell whether a request that failed in flight landed;
// the exporter asks `lastSequence` before the next append instead. Each event's timestamp is the export's time, not the
// row's: CloudWatch refuses events older than the group's retention or 14 days, and a backfill exports older rows. The
// row's own time is the line's `createdAt`.
//
// UNVERIFIED against an account: how soon `GetLogEvents` shows an event `PutLogEvents` accepted. A restart inside that
// window may append a line twice; each line carries its `seq`, so a reader can drop the repeat.

import { type AwsCredentialSource, signRequest } from '@fabrika/aws-signing'
import { z } from 'zod'
import type { AuditSink } from '../../audit-export/exporter'
import { type ExportLine, lineSequence } from '../../audit-export/record'

export interface CloudWatchSinkOptions {
	readonly region: string
	readonly logGroup: string
	readonly logStream: string
	readonly credentials: AwsCredentialSource
	/** Tests answer the requests here. */
	readonly fetch?: (input: string, init: RequestInit) => Promise<Response>
	readonly now?: () => Date
}

/** An event is its message plus 26 bytes; one is at most 256 KiB, a request at most 1 MiB and 10,000 events. */
const EVENT_OVERHEAD = 26
const MAX_EVENT_BYTES = 256 * 1024
const MAX_REQUEST_BYTES = 1024 * 1024
const MAX_BATCH_LINES = 1_000
const REQUEST_TIMEOUT_SECONDS = 30
/**
 * Events read back at once. Each task stamps its events by its own clock, so the newest by timestamp need not carry
 * the highest `seq`; the highest among the last few does, unless the clocks disagree by more than that many appends.
 */
const READ_BACK_EVENTS = 50
/** Pages `GetLogEvents` may answer empty before it reaches the stream's last event. */
const MAX_EMPTY_PAGES = 50

const putAnswer = z.object({
	rejectedLogEventsInfo: z.record(z.unknown()).optional(),
	rejectedEntityInfo: z.record(z.unknown()).optional(),
})
const getAnswer = z.object({
	events: z.array(z.object({ message: z.string() })),
	nextBackwardToken: z.string().optional(),
})
const errorAnswer = z.object({ __type: z.string().optional() })

export class CloudWatchAuditSink implements AuditSink {
	readonly identity: string
	readonly maxLineBytes = MAX_EVENT_BYTES - EVENT_OVERHEAD
	readonly maxBatchLines = MAX_BATCH_LINES
	readonly maxBatchBytes = MAX_REQUEST_BYTES - MAX_BATCH_LINES * EVENT_OVERHEAD
	readonly callTimeoutSeconds = REQUEST_TIMEOUT_SECONDS
	readonly #options: CloudWatchSinkOptions
	readonly #fetch: (input: string, init: RequestInit) => Promise<Response>
	readonly #now: () => Date

	constructor(options: CloudWatchSinkOptions) {
		this.identity = `cloudwatch:${options.region}:${options.logGroup}:${options.logStream}`
		this.#options = options
		this.#fetch = options.fetch ?? ((input, init) => fetch(input, init))
		this.#now = options.now ?? (() => new Date())
	}

	/** Reads the stream's end itself, so the database's position is not needed. */
	async lastSequence(_known: number, signal: AbortSignal): Promise<number> {
		let token: string | undefined
		for (let page = 0; page < MAX_EMPTY_PAGES; page++) {
			const answer = getAnswer.parse(
				await this.#call('GetLogEvents', {
					logGroupName: this.#options.logGroup,
					logStreamName: this.#options.logStream,
					startFromHead: false,
					limit: READ_BACK_EVENTS,
					...(token === undefined ? {} : { nextToken: token }),
				}, signal),
			)
			if (answer.events.length > 0) return Math.max(...answer.events.map((event) => lineSequence(event.message)))
			// The same token again: nothing older is left, so the stream is empty.
			if (answer.nextBackwardToken === undefined || answer.nextBackwardToken === token) return 0
			token = answer.nextBackwardToken
		}
		throw new Error('audit export: CloudWatch answered no event in the pages read')
	}

	async append(lines: readonly ExportLine[], signal: AbortSignal): Promise<void> {
		const timestamp = this.#now().getTime()
		const answer = putAnswer.parse(
			await this.#call('PutLogEvents', {
				logGroupName: this.#options.logGroup,
				logStreamName: this.#options.logStream,
				logEvents: lines.map((line) => ({ timestamp, message: line.text })),
			}, signal),
		)
		if (answer.rejectedLogEventsInfo !== undefined || answer.rejectedEntityInfo !== undefined) {
			throw new Error('audit export: CloudWatch refused some of the events')
		}
	}

	async #call(action: 'GetLogEvents' | 'PutLogEvents', payload: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
		const { region } = this.#options
		const body = JSON.stringify(payload)
		const signed = await signRequest(
			{
				method: 'POST',
				origin: `https://logs.${region}.amazonaws.com`,
				path: '/',
				headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': `Logs_20140328.${action}` },
				body,
			},
			await this.#options.credentials.current(),
			{ region, service: 'logs' },
			this.#now(),
		)
		// A signed request: never follow a redirect (the root CLAUDE.md's rule for credentialed requests).
		const response = await this.#fetch(signed.url, {
			method: 'POST',
			headers: signed.headers,
			body,
			redirect: 'manual',
			signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_SECONDS * 1000)]),
		})
		const text = await response.text()
		if (response.status !== 200) {
			// The error's type alone: a message may quote the request.
			const type = parseJson(text, errorAnswer)?.__type?.split('#').pop() ?? 'unknown'
			throw new Error(`audit export: CloudWatch ${action} answered ${response.status} (${type})`)
		}
		const parsed: unknown = JSON.parse(text)
		return parsed
	}
}

function parseJson<T>(text: string, schema: z.ZodType<T>): T | undefined {
	try {
		const result = schema.safeParse(JSON.parse(text))
		return result.success ? result.data : undefined
	} catch {
		return undefined
	}
}
