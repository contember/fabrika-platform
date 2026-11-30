import { z } from 'zod'
import { describeEmailSenderConformance } from '../conformance.js'
import { SesEmailSender } from '../ses.js'

const ACCESS_KEY_ID = 'AKIAIOSFODNN7EXAMPLE'
const SECRET_ACCESS_KEY = 'ses-conformance-secret/K7MDENG+bPxRfiCY'
const content = z.object({ Data: z.string(), Charset: z.literal('UTF-8') }).strict()
const requestSchema = z.object({
	FromEmailAddress: z.string(),
	Destination: z.object({ ToAddresses: z.tuple([z.string()]) }).strict(),
	ReplyToAddresses: z.tuple([z.string()]).optional(),
	Content: z.object({
		Simple: z.object({
			Subject: content,
			Body: z.object({ Text: content, Html: content.optional() }).strict(),
			Headers: z.array(z.object({ Name: z.string(), Value: z.string() }).strict()).optional(),
			Attachments: z.array(
				z.object({
					FileName: z.string(),
					ContentType: z.string(),
					ContentDisposition: z.literal('ATTACHMENT'),
					ContentTransferEncoding: z.literal('BASE64'),
					RawContent: z.string(),
				}).strict(),
			).optional(),
		}).strict(),
	}).strict(),
}).strict()

/** An error answer as REST-JSON services send one: the type in `x-amzn-ErrorType`, a message in the body. */
function errorAnswer(status: number, type: string): Response {
	return Response.json({ message: `private provider detail for ${type}` }, {
		status,
		headers: { 'x-amzn-ErrorType': `${type}:http://internal.amazon.com/` },
	})
}

describeEmailSenderConformance('SesEmailSender', {
	kind: 'http',
	secrets: [SECRET_ACCESS_KEY],
	create: (fetch, { timeoutMs }) =>
		new SesEmailSender({
			region: 'eu-central-1',
			credentials: { kind: 'keys', accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY },
			from: { address: 'auth@example.test' },
			fetch,
			timeoutMs,
		}),
	async readRequest(request) {
		const body = requestSchema.parse(await request.json())
		const simple = body.Content.Simple
		const from = /^(?:"?(.*?)"? )?<?([^<>]+)>?$/.exec(body.FromEmailAddress)
		const unsubscribe = simple.Headers?.find((header) => header.Name === 'List-Unsubscribe')?.Value
		return {
			to: body.Destination.ToAddresses[0],
			subject: simple.Subject.Data,
			text: simple.Body.Text.Data,
			...(simple.Body.Html === undefined ? {} : { html: simple.Body.Html.Data }),
			...(body.ReplyToAddresses === undefined ? {} : { replyTo: body.ReplyToAddresses[0] }),
			...(from?.[1] === undefined ? {} : { fromName: from[1] }),
			...(unsubscribe === undefined ? {} : { unsubscribeUrl: unsubscribe.replace(/^<(.*)>$/, '$1') }),
			...(simple.Attachments === undefined
				? {}
				: {
					attachments: simple.Attachments.map((attachment) => ({
						filename: attachment.FileName,
						contentType: attachment.ContentType,
						content: attachment.RawContent,
					})),
				}),
		}
	},
	answers: {
		accepted: () => Response.json({ MessageId: '0107019a-ses-conformance-000001' }),
		malformedSuccess: () => Response.json({}),
		// The status and type of each answer as SES's API v2 reference documents them (November 2026).
		unauthorized: () => errorAnswer(403, 'AccessDeniedException'),
		rejected: () => errorAnswer(400, 'MessageRejected'),
		rateLimited: () => errorAnswer(429, 'TooManyRequestsException'),
		unavailable: () => errorAnswer(500, 'InternalFailure'),
		quotaExceeded: () => errorAnswer(400, 'LimitExceededException'),
	},
})
