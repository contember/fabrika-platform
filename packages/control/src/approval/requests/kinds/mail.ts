// The installation's mail gate by request (ADR-0083 §8, ADR-0019 §8): a rule of one application's environment, or of every
// application, and one message of the environment released or sent again. Carrying them out takes global `mail.manage`.
// An installation service's mail, which carries sign-in links, no request reaches.

import type { AuthContext } from '@fabrika/auth'
import { canonicalJson } from '@fabrika/auth-core'
import { type ApprovalRequestDescription, CONTROL_ACTIONS } from '@fabrika/control-contract'
import { uuidv7 } from '@fabrika/platform'
import { isProxyHost } from '@fabrika/proxy-core/manifest'
import { z } from 'zod'
import { fail } from '../../../api/domain'
import { runActor } from '../../../api/runs'
import type { ControlRegistryRepository, HeldLease, MailMessageRow, MailRuleAction, MailRuleRow } from '../../../db'
import { hasMailContent } from '../../../db'
import { type MailRelay, mayRequeueMail, releaseMailMessage, requeueMailMessage } from '../../../mail-relay/queue'
import { changingMailRules } from '../../../mail-relay/rules'
import { type RequestActionContext, requestKind, type RequestKindContext, type RequestOutcome } from '../kind'
import type { JudgedEnvironment } from '../rules'
import { agentText, appIdField, envField, observed, outcomeOf, ownText, timeText } from './shared'

const EVERY = '*'
const CARRIED_OUT_BY = [{ action: CONTROL_ACTIONS.MAIL_MANAGE, at: 'global' }] as const
const nowSeconds = () => Math.floor(Date.now() / 1000)

const mailKind = {
	category: 'registry',
	requesterAction: CONTROL_ACTIONS.ACCESS_REQUEST,
	requesterAt: 'app',
	carriedOutBy: CARRIED_OUT_BY,
	coordinates: ({ appId, env }: { readonly appId: string; readonly env: string }) => ({ appId, env }),
} as const

/** Without a relay applications send by themselves: no rule decides anything, and no message is here. */
function relayOf(c: RequestActionContext): Pick<MailRelay, 'queue' | 'sender'> {
	return c.mailRelay ?? fail(503, 'this installation runs no mail relay, so no mail passes through it')
}

// ── Rules ─────────────────────────────────────────────────────────────────────

const ruleTarget = z.object({
	appId: appIdField,
	env: envField,
	/** The rule of every application instead of this environment's own; asking for it takes a global `access.request` or `mail.manage`. */
	everyApplication: z.literal(true).optional(),
	domain: z.string().max(253).refine((domain) => domain === EVERY || isProxyHost(domain), 'domain must be * or a lowercase domain'),
})
type RuleTarget = z.infer<typeof ruleTarget>

const actionField = z.enum(['pass', 'hold', 'drop'])
const ruleField = z.object({ scope: z.string(), domain: z.string(), action: actionField })
type Rule = z.infer<typeof ruleField>

const rulesAroundField = z.object({
	/** The rule of exactly this scope and domain. */
	current: z.object({ id: z.string(), action: actionField }).nullable(),
	/** The wider rules, in the order they decide where no such rule is; a message none of them covers passes. */
	wider: z.array(ruleField),
	/** The narrower rules, which decide before this one, in the order they do. */
	narrower: z.array(ruleField),
})
/** Without a transport the gate holds every message and reads no rule. */
const ruleBefore = rulesAroundField.extend({ transport: z.boolean() })
type RuleBefore = z.infer<typeof ruleBefore>

const scopeOf = (input: RuleTarget) => (input.everyApplication === true ? EVERY : `${input.appId}@${input.env}`)
const ruleOf = ({ scope, domain, action }: MailRuleRow): Rule => ({ scope, domain, action })

/** The order the gate reads rules in (`MailRuleRepository.resolve`): the exact scope first, then the exact domain. */
const breadth = (rule: { readonly scope: string; readonly domain: string }) => (rule.scope === EVERY ? 2 : 0) + (rule.domain === EVERY ? 1 : 0)

async function rulesAround(c: RequestKindContext, input: RuleTarget): Promise<z.infer<typeof rulesAroundField>> {
	const own = { scope: scopeOf(input), domain: input.domain }
	const rules = await c.repositories.mailRules.list()
	const overlapping = rules.filter((rule) =>
		(rule.scope === own.scope || rule.scope === EVERY || own.scope === EVERY)
		&& (rule.domain === own.domain || rule.domain === EVERY || own.domain === EVERY)
	).sort((a, b) => breadth(a) - breadth(b))
	const current = overlapping.find((rule) => rule.scope === own.scope && rule.domain === own.domain)
	return {
		current: current === undefined ? null : { id: current.id, action: current.action },
		wider: overlapping.filter((rule) => breadth(rule) > breadth(own)).map(ruleOf),
		narrower: overlapping.filter((rule) => breadth(rule) < breadth(own)).map(ruleOf),
	}
}

const rulesBeforeOf = async (c: RequestActionContext, input: RuleTarget): Promise<RuleBefore> => ({
	...(await rulesAround(c, input)),
	transport: relayOf(c).sender !== null,
})

const reachOfRule = async (registry: ControlRegistryRepository, input: RuleTarget): Promise<readonly JudgedEnvironment[]> =>
	input.everyApplication === true ? registry.listJudgingEnvironments() : []

/** Runs `write` only while every rule around it is as the page said. */
async function writeAsSeen(
	c: RequestActionContext,
	input: RuleTarget,
	before: RuleBefore,
	signal: AbortSignal,
	write: (held: HeldLease) => Promise<boolean>,
): Promise<void> {
	const { transport: _, ...seen } = before
	await changingMailRules(c.repositories.registry.namespaceLocks(), signal, async (held) => {
		const same = canonicalJson(await rulesAround(c, input)) === canonicalJson(seen)
		// The environment's lease, under which the request still is this execution's.
		signal.throwIfAborted()
		if (!same || !(await write(held()))) fail(409, 'a mail rule changed while the request was executed, so nothing was done; ask again')
	})
}

function admitRule(c: RequestActionContext, input: RuleTarget, requester: AuthContext): void {
	relayOf(c)
	if (input.everyApplication === true && !requester.can(CONTROL_ACTIONS.ACCESS_REQUEST) && !requester.can(CONTROL_ACTIONS.MAIL_MANAGE)) {
		fail(403, `a rule of every application is asked for with a global \`${CONTROL_ACTIONS.ACCESS_REQUEST}\` or \`${CONTROL_ACTIONS.MAIL_MANAGE}\``)
	}
}

const WHAT: Readonly<Record<MailRuleAction, string>> = {
	pass: 'it is sent without waiting for a person',
	hold: 'it waits until a person releases or drops it',
	drop: 'it is never sent, and the application is not told; its record stays',
}
const scopeName = (scope: string) => (scope === EVERY ? 'every application' : scope)
const domainName = (domain: string) => (domain === EVERY ? 'any address' : `addresses at ${domain}`)
const ruleText = (rule: Rule) => `${rule.action}: mail of ${scopeName(rule.scope)} to ${domainName(rule.domain)}`

function describeRule(input: RuleTarget, next: MailRuleAction | null, before: RuleBefore | null): ApprovalRequestDescription {
	const scope = scopeOf(input)
	const where = `mail of ${scopeName(scope)} to ${domainName(input.domain)}`
	const summary = [
		ownText(next === null ? `Remove the rule for ${where}` : `${next === 'pass' ? 'Let pass' : next === 'hold' ? 'Hold' : 'Drop'} ${where}`),
	]
	if (before === null) return { summary, facts: [] }
	const without = before.wider.length === 0
		? 'no rule decides it, so it passes'
		: `the first of these that covers a message decides it: ${before.wider.map(ruleText).join('; ')}. Any other passes`
	const asGated = (text: string) =>
		ownText(before.transport ? text : `every message waits for a person, for this installation has no mail transport. Once it has one: ${text}`)
	return {
		summary,
		facts: [
			...(next === null ? [] : [{ label: 'A message it decides', value: asGated(WHAT[next]) }]),
			{ label: 'Now', value: asGated(before.current === null ? without : `this rule says ${before.current.action}`) },
			...(next === null ? [{ label: 'Then', value: asGated(without) }] : []),
			...(before.narrower.length === 0
				? []
				: [{ label: 'Narrower rules that decide first, in this order', value: ownText(before.narrower.map(ruleText).join('; ')) }]),
			...(next === null || before.current === null || before.wider.length === 0
				? []
				: [{ label: 'Wider rules it decides before', value: ownText(before.wider.map(ruleText).join('; ')) }]),
			{
				label: 'From when',
				value: ownText(
					'for messages handed over after the approval. One held, sent or dropped already stays so. No rule covers mail of the installation itself, '
						+ 'as a sign-in link, nor an application that sends with a credential of its own, as one on a framework before 0.7 does',
				),
			},
		],
	}
}

const setInput = ruleTarget.extend({ action: actionField })

export const setMailRuleKind = requestKind<z.infer<typeof setInput>, RuleBefore>({
	...mailKind,
	kind: 'mail.rules.set',
	input: setInput,
	before: ruleBefore,
	alsoReaches: reachOfRule,
	admit: async (c, input, requester) => admitRule(c, input, requester),
	captureBefore: rulesBeforeOf,
	admitBefore: async (input, { current }) => {
		if (current?.action === input.action) fail(409, 'the rule says so already; nothing to approve')
	},
	execute: (c, input, execution, before) =>
		outcomeOf(async () => {
			const rule = { id: uuidv7(), scope: scopeOf(input), domain: input.domain, action: input.action }
			await writeAsSeen(c, input, before, execution.signal, (held) =>
				c.repositories.mailRules.replace(rule, before.current?.action ?? null, nowSeconds(), held))
			return { scope: rule.scope, domain: rule.domain, action: rule.action }
		}),
	follow: async (c, input) => {
		const { current } = await rulesAround(c, input)
		return observed(current?.action === input.action, { scope: scopeOf(input), domain: input.domain, action: input.action })
	},
	describe: (input, before) => describeRule(input, input.action, before),
})

export const removeMailRuleKind = requestKind<RuleTarget, RuleBefore>({
	...mailKind,
	kind: 'mail.rules.remove',
	input: ruleTarget,
	before: ruleBefore,
	alsoReaches: reachOfRule,
	admit: async (c, input, requester) => admitRule(c, input, requester),
	captureBefore: rulesBeforeOf,
	admitBefore: async (input, { current }) => {
		if (current === null) fail(409, `there is no rule of ${scopeName(scopeOf(input))} for ${domainName(input.domain)}`)
	},
	execute: (c, input, execution, before) =>
		outcomeOf(async () => {
			const { current } = before
			await writeAsSeen(c, input, before, execution.signal, async (held) =>
				current !== null && await c.repositories.mailRules.remove(current.id, held, current.action))
			return { scope: scopeOf(input), domain: input.domain, removed: true }
		}),
	follow: async (c, input, _execution, before) => {
		const { current } = await rulesAround(c, input)
		return observed(current?.id !== before.current?.id, { scope: scopeOf(input), domain: input.domain, removed: true })
	},
	describe: (input, before) => describeRule(input, null, before),
})

// ── One message ───────────────────────────────────────────────────────────────

const messageInput = z.object({ appId: appIdField, env: envField, messageId: z.string().min(1).max(64) })
type MessageInput = z.infer<typeof messageInput>

const messageBefore = z.union([
	z.object({
		state: z.enum(['held', 'queued', 'sending', 'sent', 'failed', 'unknown', 'dropped']),
		recipientDomain: z.string(),
		createdAt: z.number(),
		updatedAt: z.number(),
		attempts: z.number(),
		errorCode: z.string().nullable(),
		/** Who decided it last: with the state, the attempts, the time and the error it tells one outcome from another. */
		decidedBy: z.string().nullable(),
		/** Whether its text is kept, without which nothing can be sent. */
		kept: z.boolean(),
		/** Whether anything would send it: a message queued without a transport would wait for one, however long. */
		transport: z.boolean(),
		/** Whether a person may send it again over this installation's transport. */
		requeueable: z.boolean(),
	}),
	z.object({ gone: z.literal(true) }),
])
type MessageBefore = z.infer<typeof messageBefore>

/** The message, where the environment sent it; an absent one and another sender's answer the same. */
async function messageOf(c: RequestKindContext, input: MessageInput): Promise<MailMessageRow | null> {
	const row = await c.repositories.mailMessages.get(input.messageId)
	return row !== null && row.sender === `${input.appId}@${input.env}` ? row : null
}

async function admitMessage(c: RequestActionContext, input: MessageInput): Promise<void> {
	relayOf(c)
	if ((await messageOf(c, input)) === null) fail(404, `${input.appId}@${input.env} sent no message ${input.messageId}`)
}

async function messageBeforeOf(c: RequestActionContext, input: MessageInput): Promise<MessageBefore> {
	const row = await messageOf(c, input)
	if (row === null) return { gone: true }
	return {
		state: row.state,
		recipientDomain: row.recipient_domain,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		attempts: row.attempts,
		errorCode: row.error_code,
		decidedBy: row.decided_by,
		kept: hasMailContent(row) && (await c.repositories.mailMessages.content(row)) !== null,
		transport: relayOf(c).sender !== null,
		requeueable: mayRequeueMail(row, relayOf(c).sender),
	}
}

function admitSending(before: MessageBefore): void {
	if (!('gone' in before) && !before.transport) fail(409, 'this installation has no mail transport, so nothing would send the message')
}

/** The approver reads on the page what `mail.read` guards: the domain, the time and the state. */
const messageKind = {
	...mailKind,
	carriedOutBy: [...CARRIED_OUT_BY, { action: CONTROL_ACTIONS.MAIL_READ, at: 'app' }],
} as const

function describeMessage(
	input: MessageInput,
	before: MessageBefore | null,
	words: { readonly title: string; readonly effect: string },
): ApprovalRequestDescription {
	const summary = [ownText(`${words.title} of ${input.appId}@${input.env}`)]
	const message = { label: 'Message', value: agentText(input.messageId) }
	if (before === null || 'gone' in before) return { summary, facts: [message] }
	return {
		summary,
		facts: [
			message,
			{ label: 'To', value: ownText(`an address at ${before.recipientDomain}`) },
			{ label: 'Handed over', value: timeText(before.createdAt) },
			{ label: 'State', value: ownText(before.errorCode === null ? before.state : `${before.state} (${before.errorCode})`) },
			{ label: 'On approval', value: ownText(words.effect) },
			{
				label: 'What it says',
				value: ownText(
					'this page does not show the recipient, the subject or the text. The message has a page under Mail, which shows them to one who may read mail content',
				),
			},
		],
	}
}

export const releaseMailKind = requestKind<MessageInput, MessageBefore>({
	...messageKind,
	kind: 'mail.messages.release',
	input: messageInput,
	before: messageBefore,
	admit: admitMessage,
	captureBefore: messageBeforeOf,
	admitBefore: async (_input, before) => {
		if ('gone' in before || before.state !== 'held') fail(409, 'the message is not held; nothing to approve')
		if (!before.kept) fail(409, 'the text of the message is gone, so nothing could send it')
		admitSending(before)
	},
	execute: (c, input) =>
		outcomeOf(async () => {
			const deps = { messages: c.repositories.mailMessages, queue: relayOf(c).queue }
			if (!(await releaseMailMessage(deps, input.messageId, runActor(c.auth), nowSeconds()))) fail(409, 'the message is not held any more')
			return { messageId: input.messageId, state: 'queued' }
		}),
	follow: async (c, input): Promise<RequestOutcome> => {
		const row = await messageOf(c, input)
		if (row === null || row.state === 'held') return { state: 'failed', error: 'the message was not released; ask again if it is still needed' }
		if (row.state === 'dropped') return { state: 'failed', error: 'a person dropped the message meanwhile' }
		return { state: 'executed', result: { messageId: row.id } }
	},
	describe: (input, before) =>
		describeMessage(input, before, {
			title: 'Send a held message',
			effect: 'the mail transport of the installation sends it to its recipient. A message that was sent cannot be taken back',
		}),
})

export const requeueMailKind = requestKind<MessageInput, MessageBefore>({
	...messageKind,
	kind: 'mail.messages.requeue',
	input: messageInput,
	before: messageBefore,
	admit: admitMessage,
	captureBefore: messageBeforeOf,
	admitBefore: async (_input, before) => {
		admitSending(before)
		if ('gone' in before || !before.requeueable || !before.kept) {
			fail(
				409,
				'the message cannot be sent again: it did not fail, its outcome is unknown over a transport that could deliver it twice, or its text is gone',
			)
		}
	},
	execute: (c, input, _execution, before) =>
		outcomeOf(async () => {
			const { queue, sender } = relayOf(c)
			const deps = { messages: c.repositories.mailMessages, queue, sender }
			if ('gone' in before || !(await requeueMailMessage(deps, input.messageId, runActor(c.auth), nowSeconds(), before))) {
				fail(409, 'the message cannot be sent again any more, or was sent again meanwhile')
			}
			return { messageId: input.messageId, state: 'queued' }
		}),
	follow: async (c, input, _execution, before): Promise<RequestOutcome> => {
		const row = await messageOf(c, input)
		// Sending again spends the attempts anew and stamps the row, so an untouched one was not sent again.
		if (
			row === null || 'gone' in before || (row.state === before.state && row.attempts === before.attempts && row.updated_at === before.updatedAt
				&& row.error_code === before.errorCode && row.decided_by === before.decidedBy)
		) {
			return { state: 'failed', error: 'the message was not sent again; ask again if it is still needed' }
		}
		return { state: 'executed', result: { messageId: row.id } }
	},
	describe: (input, before) =>
		describeMessage(input, before, {
			title: 'Send again a message',
			effect: `${
				before !== null && !('gone' in before) && before.state === 'unknown'
					? 'its last attempt ended without an answer, so the recipient may have it already'
					: 'its last attempt failed; the recipient may still have it from an earlier one that ended without an answer'
			}. It goes to the mail provider again, so it can arrive twice. A message that was sent cannot be taken back`,
		}),
})
