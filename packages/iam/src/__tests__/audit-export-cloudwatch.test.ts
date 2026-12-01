// The CloudWatch Logs sink and `FABRIKA_IAM_AUDIT_EXPORT`, against a stubbed endpoint: what is sent, what an answer
// means, and which configurations boot.

import type { AwsCredentialSource } from '@fabrika/aws-signing'
import { describe, expect, test } from 'bun:test'
import { CloudWatchAuditSink } from '../node/audit-export/cloudwatch'
import { parseAuditExportConfig } from '../node/audit-export/config'

interface Sent {
	readonly url: string
	readonly headers: Headers
	readonly body: Record<string, unknown>
	readonly redirect: RequestRedirect | undefined
}

const credentials: AwsCredentialSource = { current: () => Promise.resolve({ accessKeyId: 'AKIDEXAMPLE0000000', secretAccessKey: 'secret-key' }) }
const signal = new AbortController().signal

function sinkAnswering(...answers: Response[]): { sink: CloudWatchAuditSink; sent: Sent[] } {
	const sent: Sent[] = []
	const sink = new CloudWatchAuditSink({
		region: 'eu-central-1',
		logGroup: '/fabrika/audit/iam',
		logStream: 'export',
		credentials,
		now: () => new Date('2026-12-01T10:00:00Z'),
		fetch: (url, init) => {
			sent.push({ url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)), redirect: init.redirect })
			const answer = answers.shift()
			return answer === undefined ? Promise.reject(new Error('no answer left')) : Promise.resolve(answer)
		},
	})
	return { sink, sent }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

describe('the CloudWatch sink', () => {
	test('appends the lines as events of its stream, signed, at the export time, following no redirect', async () => {
		const { sink, sent } = sinkAnswering(json({ nextSequenceToken: 'x' }))
		await sink.append([{ seq: 1, text: '{"seq":1}' }, { seq: 2, text: '{"seq":2}' }], signal)
		expect(sent).toHaveLength(1)
		const [request] = sent
		expect(request?.url).toBe('https://logs.eu-central-1.amazonaws.com/')
		expect(request?.headers.get('x-amz-target')).toBe('Logs_20140328.PutLogEvents')
		expect(request?.headers.get('authorization')).toContain('/eu-central-1/logs/aws4_request')
		expect(request?.redirect).toBe('manual')
		const at = Date.parse('2026-12-01T10:00:00Z')
		expect(request?.body).toEqual({
			logGroupName: '/fabrika/audit/iam',
			logStreamName: 'export',
			logEvents: [{ timestamp: at, message: '{"seq":1}' }, { timestamp: at, message: '{"seq":2}' }],
		})
		expect(sink.identity).toBe('cloudwatch:eu-central-1:/fabrika/audit/iam:export')
	})

	test('an append some of whose events were refused, an error and a redirect each fail, naming no more than the error type', async () => {
		const refused = sinkAnswering(json({ rejectedLogEventsInfo: { tooOldLogEventEndIndex: 0 } }))
		await expect(refused.sink.append([{ seq: 1, text: '{}' }], signal)).rejects.toThrow('refused some of the events')
		const denied = sinkAnswering(json({ __type: 'com.amazonaws#AccessDeniedException', message: 'User arn:aws:sts::123 is not authorized' }, 400))
		const failure = denied.sink.append([{ seq: 1, text: '{}' }], signal)
		await expect(failure).rejects.toThrow('PutLogEvents answered 400 (AccessDeniedException)')
		await expect(failure).rejects.not.toThrow('arn:aws')
		const moved = sinkAnswering(new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/' } }))
		await expect(moved.sink.append([{ seq: 1, text: '{}' }], signal)).rejects.toThrow('answered 307')
		expect(moved.sent).toHaveLength(1)
	})

	test("reads back the stream's last line, through empty pages, and an empty stream as 0", async () => {
		const last = sinkAnswering(json({ events: [{ message: '{"seq":41,"source":"auth_log"}' }], nextBackwardToken: 'b/1' }))
		expect(await last.sink.lastSequence(0, signal)).toBe(41)
		expect(last.sent[0]?.headers.get('x-amz-target')).toBe('Logs_20140328.GetLogEvents')
		expect(last.sent[0]?.body).toMatchObject({ startFromHead: false, limit: 50 })

		// Two tasks' clocks disagree: the newest event by timestamp is not the highest place.
		const skewed = sinkAnswering(json({ events: [{ message: '{"seq":43}' }, { message: '{"seq":41}' }], nextBackwardToken: 'b/1' }))
		expect(await skewed.sink.lastSequence(0, signal)).toBe(43)

		const paged = sinkAnswering(json({ events: [], nextBackwardToken: 'b/2' }), json({ events: [{ message: '{"seq":7}' }], nextBackwardToken: 'b/3' }))
		expect(await paged.sink.lastSequence(0, signal)).toBe(7)
		expect(paged.sent[1]?.body).toMatchObject({ nextToken: 'b/2' })

		const empty = sinkAnswering(json({ events: [], nextBackwardToken: 'b/9' }), json({ events: [], nextBackwardToken: 'b/9' }))
		expect(await empty.sink.lastSequence(0, signal)).toBe(0)
	})

	test('a stream holding a line this export did not write is refused, not overwritten or counted', async () => {
		const foreign = sinkAnswering(json({ events: [{ message: 'hello' }] }))
		await expect(foreign.sink.lastSequence(0, signal)).rejects.toThrow('did not write')
	})
})

describe('FABRIKA_IAM_AUDIT_EXPORT', () => {
	const role = { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/credentials/abc' }
	const value = { kind: 'cloudwatch', region: 'eu-central-1', logGroup: '/fabrika/audit/iam', logStream: 'export' }

	test('absent or empty is no export; a CloudWatch sink with the task role boots', () => {
		expect(parseAuditExportConfig({})).toBeNull()
		expect(parseAuditExportConfig({ FABRIKA_IAM_AUDIT_EXPORT: ' ' })).toBeNull()
		expect(parseAuditExportConfig({ ...role, FABRIKA_IAM_AUDIT_EXPORT: JSON.stringify(value) })).toEqual({
			...value,
			kind: 'cloudwatch',
			credentialsPath: '/v2/credentials/abc',
		})
	})

	test('another form, an unknown kind, an extra field or no task role fails the boot without quoting the value', () => {
		const parse = (raw: string, source: Record<string, string> = role) => () => parseAuditExportConfig({ ...source, FABRIKA_IAM_AUDIT_EXPORT: raw })
		expect(parse('{secret')).toThrow('is not JSON')
		expect(parse(JSON.stringify({ ...value, kind: 'qldb' }))).toThrow('of another form (kind)')
		expect(parse(JSON.stringify({ ...value, region: 'Mars' }))).toThrow('of another form (region)')
		expect(parse(JSON.stringify({ ...value, logGroup: 'a b' }))).toThrow('of another form (logGroup)')
		expect(parse(JSON.stringify({ ...value, accessKey: 'AKIA' }))).toThrow('of another form')
		expect(parse(JSON.stringify({ ...value, accessKey: 'AKIA' }))).not.toThrow('AKIA')
		expect(parse(JSON.stringify(value), {})).toThrow('needs the task role')
	})
})
