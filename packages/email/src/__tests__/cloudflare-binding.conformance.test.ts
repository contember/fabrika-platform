import { CloudflareBindingEmailSender, type SendEmailBinding, type SendEmailBuilder } from '../cloudflare-binding.js'
import { describeEmailSenderConformance, type WireMessage } from '../conformance.js'

let sent: SendEmailBuilder[] = []

const binding: SendEmailBinding = {
	async send(message) {
		sent.push(message)
		return { messageId: `<binding-${sent.length}@example.test>` }
	},
}

/** What the binding received, in the message's own terms. */
function wireOf(message: SendEmailBuilder): WireMessage {
	const unsubscribe = message.headers?.['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click'
		? message.headers['List-Unsubscribe']?.replace(/^<(.*)>$/, '$1')
		: undefined
	return {
		to: message.to,
		subject: message.subject,
		text: message.text,
		...(message.html === undefined ? {} : { html: message.html }),
		...(message.replyTo === undefined ? {} : { replyTo: message.replyTo }),
		...(typeof message.from === 'string' ? {} : { fromName: message.from.name }),
		...(unsubscribe === undefined ? {} : { unsubscribeUrl: unsubscribe }),
		...(message.attachments === undefined ? {} : {
			attachments: message.attachments.map((attachment) => ({
				filename: attachment.filename,
				contentType: attachment.type,
				content: attachment.content,
			})),
		}),
	}
}

describeEmailSenderConformance('CloudflareBindingEmailSender', {
	kind: 'local',
	async create() {
		sent = []
		return new CloudflareBindingEmailSender({ binding, from: { address: 'auth@example.test' } })
	},
	async stored() {
		return sent.map(wireOf)
	},
})
