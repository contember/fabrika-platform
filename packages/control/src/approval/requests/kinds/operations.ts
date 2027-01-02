// An environment's alerts and health checks by request (ADR-0083 §8). Operations keeps them: Control binds what it
// reads there, and the approver's own console token makes the change, which Operations writes only over what the page
// showed. The address of a webhook often holds a token, so it waits sealed and is never shown.

import { sha256Hex } from '@fabrika/auth-core'
import { type ApprovalRequestDescription, type ApprovalRequestText, CONTROL_ACTIONS } from '@fabrika/control-contract'
import { OPERATIONS_ACTIONS } from '@fabrika/operations-contract/access'
import {
	applicationAlertKindSchema,
	canonicalWebhookTarget,
	channelStateSchema,
	DEFAULT_FAILURE_THRESHOLD,
	DEFAULT_HEALTH_TIMEOUT_MS,
	DEFAULT_RECOVERY_THRESHOLD,
	healthCheckSettingsSchema,
	healthCheckStateSchema,
	isValidWebhookTarget,
	MAX_HEALTH_TIMEOUT_MS,
	type OperationsApplicationAlertKind,
	type OperationsHealthCheckSettings,
	type OperationsHealthCheckState,
	type OperationsSettings,
	type OperationsSettingsChange,
	resolveHealthCheckUrl,
	spikeSettingSchema,
} from '@fabrika/operations-contract/settings'
import type { JsonValue } from '@fabrika/provider-contract'
import { z } from 'zod'
import { fail } from '../../../api/domain'
import { requireVault } from '../../../api/vault'
import {
	type RequestCoordinates,
	type RequestExecution,
	type RequestExecutionContext,
	requestKind,
	type RequestKindContext,
	type RequestOutcome,
} from '../kind'
import { discardSealed, sealedField, sealedValue, sealValue, valueText } from './secrets'
import { agentText, appIdField, envField, observed, outcomeOf, ownText } from './shared'

const operationsKind = {
	category: 'registry',
	requesterAction: CONTROL_ACTIONS.ACCESS_REQUEST,
	requesterAt: 'app',
	carriedOutBy: [{ action: OPERATIONS_ACTIONS.MANAGE, at: 'app' }],
	coordinates: ({ appId, env }: RequestCoordinates) => ({ appId, env }),
} as const

const where = { appId: appIdField, env: envField }
const idField = z.string().min(1).max(64)

const requireOperations = (c: RequestKindContext) =>
	c.operations ?? fail(503, 'this installation has no Operations service Control can reach, so it has no alerts and no health checks')

/** What Operations holds of the environment; refused where it holds nothing or cannot say. */
async function settingsOf(c: RequestKindContext, { appId, env }: RequestCoordinates): Promise<OperationsSettings> {
	return (await requireOperations(c).settings({ appId, env })) ?? fail(409, `Operations does not know ${appId}@${env}; ask again once it does`)
}

/** Make the change as the approver. */
function apply(c: RequestExecutionContext, sourceId: string, change: OperationsSettingsChange, execution: RequestExecution): Promise<void> {
	const approver = c.operationsApprover ?? fail(503, 'Control cannot reach Operations as you, so nothing was done')
	return approver.apply(sourceId, change, execution.signal)
}

/** What a request did, for its requester: what it named itself, and never what was there before. */
function named(
	{ appId: _app, env: _env, ...fields }: { readonly appId: string; readonly env: string } & Readonly<Record<string, JsonValue | undefined>>,
) {
	const result: Record<string, JsonValue> = {}
	for (const [field, value] of Object.entries(fields)) if (value !== undefined) result[field] = value
	return result
}

/** Settle an interrupted change by what Operations holds now; one that does not answer leaves it unsettled. */
async function followed(
	c: RequestKindContext,
	at: RequestCoordinates,
	result: JsonValue,
	applied: (settings: OperationsSettings) => boolean,
): Promise<RequestOutcome> {
	const settings = await requireOperations(c).settings(at)
	if (settings === null) {
		return {
			state: 'failed',
			error: `Operations no longer knows ${at.appId}@${at.env}, so whether the change was made cannot be read; `
				+ 'look at its alerts and health checks if the environment comes back',
		}
	}
	return observed(applied(settings), result)
}

// ── What an alert is, and whom it reaches ─────────────────────────────────────

const ERROR_SAYS = 'the title of the error, which may hold what the application wrote into its message, and the fingerprint of the error'
const CHECK_SAYS = 'the id of the check in Operations, its state before and after, and the time'

const ALERTS: Readonly<Record<OperationsApplicationAlertKind, { readonly of: string; readonly when: string; readonly says: string }>> = {
	new_issue: {
		of: 'a new error',
		when: 'an error is reported that the environment did not report before; at most ten messages in ten minutes to one webhook',
		says: ERROR_SAYS,
	},
	regression: { of: 'an error that came back', when: 'an error marked resolved is reported again', says: ERROR_SAYS },
	spike: {
		of: 'a burst of one error',
		when: 'one error comes in a minute as many times as the threshold says, or more; at most once in fifteen minutes for one error',
		says: 'the fingerprint of the error, how many times it came and the threshold',
	},
	failed_check: { of: 'a failed health check', when: 'a health check failed as many times in a row as it is set to', says: CHECK_SAYS },
	recovery: {
		of: 'a recovered health check',
		when: 'a health check that had failed succeeds as many times in a row as it is set to',
		says: CHECK_SAYS,
	},
	unhealthy_telemetry: {
		of: 'lost error reports',
		when: 'Operations could not store an error report of the environment; it is raised once',
		says: 'the state before and after, and the time',
	},
}
const saysOf = (alert: OperationsApplicationAlertKind) => `${ALERTS[alert].says}; and the id of the environment in Operations`

/** One alert as it stands: whether it is on, and every webhook it has. */
const alertState = z.object({
	alert: applicationAlertKindSchema,
	on: z.boolean(),
	webhooks: z.array(z.object({ id: z.string(), host: z.string(), enabled: z.boolean() })),
})
type AlertState = z.infer<typeof alertState>

function stateOf(settings: OperationsSettings, alert: OperationsApplicationAlertKind): AlertState {
	return {
		alert,
		on: alert === 'spike' ? settings.spike?.enabled === true : settings.rules.some((rule) => rule.alert === alert && rule.enabled),
		webhooks: settings.channels.filter((channel) => channel.alert === alert).map(({ id, host, enabled }) => ({ id, host, enabled })),
	}
}

const hostsOf = (state: AlertState) => state.webhooks.filter((webhook) => webhook.enabled).map((webhook) => webhook.host)

/** Whom an alert reaches, in words. */
function reaches(state: AlertState): string {
	const hosts = hostsOf(state)
	if (!state.on) return 'nobody: this alert is off'
	return hosts.length === 0 ? 'nobody: the alert is on, but has no webhook that is on' : hosts.join(', ')
}

const nobodyIsTold = (alert: OperationsApplicationAlertKind) =>
	ownText(`After the approval nobody is told of ${ALERTS[alert].of} in this environment; the console still shows it`)

// ── An alert switched, or the spike threshold ─────────────────────────────────

const alertInput = z.object({
	...where,
	alert: applicationAlertKindSchema,
	enabled: z.boolean(),
	/** How many times one error comes in a minute; a spike's alone. */
	threshold: z.number().int().min(1).max(1_000_000).optional(),
}).refine((input) => input.threshold === undefined || input.alert === 'spike', 'only the spike alert has a threshold')
type AlertInput = z.infer<typeof alertInput>

const alertBefore = z.object({
	sourceId: z.string(),
	state: alertState,
	/** The row as stored: null where nothing was set yet, and for the other kind of alert. */
	spike: spikeSettingSchema.nullable(),
	rule: z.boolean().nullable(),
})
type AlertBefore = z.infer<typeof alertBefore>

const ruleOf = (settings: OperationsSettings, alert: OperationsApplicationAlertKind) =>
	settings.rules.find((rule) => rule.alert === alert)?.enabled ?? null

/** The threshold a spike request leaves: the one it names, or the one there is. */
const thresholdAfter = (input: AlertInput, before: AlertBefore) => input.threshold ?? before.spike?.threshold

function alertChange(input: AlertInput, before: AlertBefore): OperationsSettingsChange {
	if (input.alert !== 'spike') return { kind: 'rule', alert: input.alert, expected: before.rule, next: input.enabled }
	const threshold = thresholdAfter(input, before) ?? fail(400, 'this environment has no spike threshold yet; name one in `threshold`')
	return { kind: 'spike', expected: before.spike, next: { threshold, enabled: input.enabled } }
}

const times = (count: number) => (count === 1 ? 'once' : `${count} times`)

function describeAlert(input: AlertInput, before: AlertBefore | null): ApprovalRequestDescription {
	const alert = ALERTS[input.alert]
	const limit = input.threshold === undefined ? '' : `, from ${times(input.threshold)} a minute`
	const summary = [ownText(`Turn ${input.enabled ? 'on' : 'off'} the alert of ${alert.of} in ${input.appId}@${input.env}${limit}`)]
	if (before === null) return { summary, facts: [] }
	const threshold = thresholdAfter(input, before)
	const now = `${before.state.on ? 'on' : 'off'}${before.spike === null ? '' : `, ${times(before.spike.threshold)} a minute`}`
	const silenced = !input.enabled && before.state.on && hostsOf(before.state).length > 0
	return {
		summary,
		facts: [
			{ label: 'It is raised when', value: ownText(alert.when) },
			...(threshold === undefined ? [] : [{ label: 'Threshold', value: ownText(`${times(threshold)} a minute`) }]),
			{ label: 'Now', value: ownText(`${now}; it reaches ${reaches(before.state)}`) },
			{ label: 'Whom it then reaches', value: ownText(reaches({ ...before.state, on: input.enabled })) },
			...(input.enabled ? [{ label: 'What a message holds', value: ownText(saysOf(input.alert)) }] : []),
		],
		...(silenced ? { warnings: [nobodyIsTold(input.alert), ownText('A message that already waits to be sent is still sent')] } : {}),
	}
}

export const setAlertKind = requestKind<AlertInput, AlertBefore>({
	...operationsKind,
	kind: 'operations.alerts.set',
	input: alertInput,
	before: alertBefore,
	captureBefore: async (c, input) => {
		const settings = await settingsOf(c, input)
		const spike = input.alert === 'spike'
		return {
			sourceId: settings.sourceId,
			state: stateOf(settings, input.alert),
			spike: spike ? settings.spike : null,
			rule: spike ? null : ruleOf(settings, input.alert),
		}
	},
	admitBefore: async (input, before) => {
		const change = alertChange(input, before)
		const same = change.kind === 'spike'
			? change.expected?.threshold === change.next.threshold && change.expected.enabled === change.next.enabled
			: before.state.on === input.enabled
		if (same) fail(409, `the alert is ${input.enabled ? 'on' : 'off'} so already; nothing to approve`)
	},
	execute: (c, input, execution, before) =>
		outcomeOf(async () => {
			await apply(c, before.sourceId, alertChange(input, before), execution)
			return named(input)
		}),
	follow: (c, input, _execution, before) =>
		followed(c, input, named(input), (settings) => {
			if (input.alert !== 'spike') return ruleOf(settings, input.alert) === input.enabled
			return settings.spike?.threshold === thresholdAfter(input, before) && settings.spike?.enabled === input.enabled
		}),
	describe: (input, before) => describeAlert(input, before),
})

// ── A webhook ─────────────────────────────────────────────────────────────────

const channelFields = {
	...where,
	/** The webhook to change; absent, a new one is added. */
	channelId: idField.optional(),
	/** What it is told of. What a change leaves out stays as it is. */
	alert: applicationAlertKindSchema.optional(),
	enabled: z.boolean().optional(),
}
const channelAsked = z.object({
	...channelFields,
	target: z.string().max(2_048).refine(
		isValidWebhookTarget,
		'must be a public HTTPS address without a user, a password or a fragment',
	).optional(),
})
type ChannelAsked = z.infer<typeof channelAsked>

/** As the row stores it: the address sealed, beside the host the page shows and the digest Operations answers of one. */
const channelInput = z.object({
	...channelFields,
	target: z.object({ host: z.string(), digest: z.string(), sealed: sealedField }).optional(),
})
type ChannelInput = z.infer<typeof channelInput>

const channelField = channelStateSchema.extend({ host: z.string() })
type Channel = z.infer<typeof channelField>

const channelBefore = z.object({
	sourceId: z.string(),
	current: channelField.nullable(),
	/** The alert it will serve, then the one it serves now when that is another. */
	alerts: z.array(alertState),
	/** What other webhooks of the environment send to the address it has now. */
	sameAddress: z.array(applicationAlertKindSchema),
})
type ChannelBefore = z.infer<typeof channelBefore>

function channelOf(settings: OperationsSettings, id: string): Channel | null {
	const channel = settings.channels.find((row) => row.id === id)
	return channel === undefined ? null : { alert: channel.alert, enabled: channel.enabled, targetDigest: channel.targetDigest, host: channel.host }
}

const expectedOf = ({ host: _, ...state }: Channel) => state

const NEW_CHANNEL = 'a new webhook takes `alert` and `target`'

/** What the webhook will be, with the host of its address. */
function nextChannel(input: ChannelInput, current: Channel | null) {
	return {
		alert: input.alert ?? current?.alert ?? fail(400, NEW_CHANNEL),
		host: input.target?.host ?? current?.host ?? fail(400, NEW_CHANNEL),
		enabled: input.enabled ?? current?.enabled ?? true,
	}
}

const noChannel = (at: RequestCoordinates, id: string) => fail(409, `${at.appId}@${at.env} has no webhook ${id}`)

async function channelBeforeOf(c: RequestKindContext, input: ChannelInput): Promise<ChannelBefore> {
	const settings = await settingsOf(c, input)
	const current = input.channelId === undefined ? null : channelOf(settings, input.channelId) ?? noChannel(input, input.channelId)
	const alerts = new Set([nextChannel(input, current).alert, ...(current === null ? [] : [current.alert])])
	const sameAddress = new Set(
		settings.channels
			.filter((other) => other.id !== input.channelId && other.enabled && other.targetDigest === current?.targetDigest)
			.map((other) => other.alert)
			.filter((alert) => stateOf(settings, alert).on),
	)
	return { sourceId: settings.sourceId, current, alerts: [...alerts].map((alert) => stateOf(settings, alert)), sameAddress: [...sameAddress] }
}

const newAddress = (input: ChannelInput, current: Channel | null) => input.target !== undefined && input.target.digest !== current?.targetDigest

function channelResult({ target: _, ...input }: ChannelInput, execution: RequestExecution) {
	return named({ ...input, channelId: input.channelId ?? execution.operationId })
}

export const setChannelKind = requestKind<ChannelInput, ChannelBefore, ChannelAsked>({
	...operationsKind,
	kind: 'operations.channels.set',
	input: channelInput,
	before: channelBefore,
	asked: {
		schema: channelAsked,
		coordinates: operationsKind.coordinates,
		hold: async (c, { target, ...asked }, requestId) => {
			if (asked.channelId === undefined && (target === undefined || asked.alert === undefined)) fail(400, NEW_CHANNEL)
			if (target === undefined) return { input: asked }
			const sealed = await sealValue(c, requestId, target)
			return {
				input: { ...asked, target: { host: new URL(target).host, digest: sha256Hex(canonicalWebhookTarget(target)), sealed } },
				fingerprint: sealed.fingerprint,
			}
		},
	},
	captureBefore: channelBeforeOf,
	admitBefore: async (input, { current }) => {
		if (current === null) return
		const next = nextChannel(input, current)
		if (!newAddress(input, current) && next.alert === current.alert && next.enabled === current.enabled) {
			fail(409, 'the webhook is set so already; nothing to approve')
		}
	},
	execute: async (c, input, execution, before) => {
		const target = input.target === undefined ? null : await sealedValue(await requireVault(c), input.target.sealed, execution.requestId)
		if (input.target !== undefined && target === null) {
			return { state: 'failed', error: 'the sealed address is gone, so nothing changed; ask again' }
		}
		return outcomeOf(async () => {
			const { alert, enabled } = nextChannel(input, before.current)
			const id = input.channelId ?? execution.operationId
			const expected = before.current === null ? null : expectedOf(before.current)
			await apply(c, before.sourceId, { kind: 'channel', id, expected, next: { alert, enabled, target } }, execution)
			return channelResult(input, execution)
		})
	},
	follow: async (c, input, execution, before) => {
		const digest = input.target?.digest ?? before.current?.targetDigest
		const { alert, enabled } = nextChannel(input, before.current)
		const id = input.channelId ?? execution.operationId
		// Somebody else may have made the same change meanwhile, which drops nothing of what waited before it.
		const unconfirmed = before.current !== null && (newAddress(input, before.current) || alert !== before.current.alert)
		const result = {
			...channelResult(input, execution),
			...(unconfirmed
				? { waitingMessages: 'whether what waited before the change was dropped could not be confirmed, so it may still be sent' }
				: {}),
		}
		return followed(c, input, result, (settings) => {
			const now = channelOf(settings, id)
			return now !== null && now.alert === alert && now.enabled === enabled && now.targetDigest === digest
		})
	},
	discard: async (c, input) => {
		if (input.target !== undefined) await discardSealed(c, input.target.sealed)
	},
	describe: (input, before) => describeChannel(input, before),
})

/** What a webhook that serves an alert now no longer does once it is changed or removed. */
function stopped(
	before: { readonly current: Channel; readonly alerts: readonly AlertState[] },
	id: string,
	keepsAlert: boolean,
): ApprovalRequestText[] {
	const { current } = before
	const state = before.alerts.find((alert) => alert.alert === current.alert)
	if (state === undefined || !state.on || !current.enabled || keepsAlert) return []
	const others = hostsOf({ ...state, webhooks: state.webhooks.filter((webhook) => webhook.id !== id) })
	if (others.length === 0) return [nobodyIsTold(current.alert)]
	return [
		ownText(`After the approval ${current.host} is no longer told of ${ALERTS[current.alert].of} by this webhook; still told: ${others.join(', ')}`),
	]
}

const channelText = (channel: Channel) => `told of ${ALERTS[channel.alert].of} at ${channel.host}; ${channel.enabled ? 'on' : 'off'}`

function otherWebhooks(state: AlertState, except: string | undefined): string {
	const others = state.webhooks.filter((webhook) => webhook.id !== except)
	return others.length === 0 ? 'none' : others.map((webhook) => `${webhook.host} (${webhook.enabled ? 'on' : 'off'})`).join(', ')
}

/** What becomes of messages queued for the webhook before the change; null for a new one, or where nothing changes for them. */
function waitingMessages(input: ChannelInput, current: Channel | null, next: ReturnType<typeof nextChannel>): string | null {
	if (current === null) return null
	if (newAddress(input, current) || next.alert !== current.alert) {
		return `they are dropped; one that is on its way at that moment may still reach ${current.host}`
	}
	if (next.enabled === current.enabled) return null
	return next.enabled
		? `those that waited to tell of ${ALERTS[next.alert].of} are sent then, however old; any queued for another alert are not`
		: `those that wait to tell of ${
			ALERTS[next.alert].of
		} are kept, and sent if the webhook is turned on again; one that is being sent at that moment still goes out`
}

function replacedAddress({ host }: Channel, sameAddress: readonly OperationsApplicationAlertKind[]): ApprovalRequestText {
	const others = sameAddress.map((alert) => ALERTS[alert].of).join(', ')
	return ownText(
		`The address it has now, at ${host}, is told nothing more by this webhook${others === '' ? '' : `; other webhooks still tell it of ${others}`}`,
	)
}

function describeChannel(input: ChannelInput, before: ChannelBefore | null): ApprovalRequestDescription {
	const at = `${input.appId}@${input.env}`
	const title = input.channelId === undefined
		? `Add a webhook told of ${input.alert === undefined ? 'an alert' : ALERTS[input.alert].of} in ${at}`
		: `${input.enabled === false ? 'Turn off' : 'Change'} a webhook of ${at}`
	const summary = [ownText(title), ...(input.target === undefined ? [] : [ownText(', at '), agentText(input.target.host)])]
	const id = input.channelId === undefined ? [] : [{ label: 'Webhook', value: agentText(input.channelId) }]
	const address = input.target === undefined ? [] : [{
		label: 'New address',
		value: ownText(`${valueText(input.target.sealed, before !== null)}. Only its host is shown: the rest may hold a token`),
	}]
	if (before === null) return { summary, facts: [...id, ...address] }
	const next = nextChannel(input, before.current)
	const state = before.alerts.find(({ alert }) => alert === next.alert)
	const effect = !next.enabled
		? 'it is off: nothing is sent to it'
		: state?.on === true
		? 'it is on'
		: 'it is on, but nothing new is sent yet: this alert is off in the environment'
	const waiting = waitingMessages(input, before.current, next)
	const replaced = before.current !== null && before.current.enabled && newAddress(input, before.current)
		? [replacedAddress(before.current, before.sameAddress)]
		: []
	return {
		summary,
		facts: [
			...id,
			{ label: 'Messages go to', value: input.target === undefined ? ownText(next.host) : agentText(next.host) },
			...address,
			{ label: 'It is told when', value: ownText(ALERTS[next.alert].when) },
			{ label: 'What a message holds', value: ownText(saysOf(next.alert)) },
			{ label: 'After the approval', value: ownText(effect) },
			...(waiting === null ? [] : [{ label: 'Messages that wait to be sent', value: ownText(waiting) }]),
			{ label: 'Now', value: ownText(before.current === null ? 'there is no such webhook' : channelText(before.current)) },
			...(state === undefined ? [] : [{ label: 'Other webhooks of this alert', value: ownText(otherWebhooks(state, input.channelId)) }]),
		],
		warnings: [
			...(input.target === undefined ? [] : [ownText('Whoever runs the host reads these messages. Fabrika does not check whose it is')]),
			...replaced,
			...(before.current === null || input.channelId === undefined
				? []
				: stopped({ current: before.current, alerts: before.alerts }, input.channelId, next.enabled && next.alert === before.current.alert)),
		],
	}
}

const channelRemoval = z.object({ ...where, channelId: idField })
type ChannelRemoval = z.infer<typeof channelRemoval>

const removalBefore = z.object({
	sourceId: z.string(),
	current: channelField,
	/** The delivery history names it, so Operations keeps it. */
	notified: z.boolean(),
	alerts: z.array(alertState),
})
type RemovalBefore = z.infer<typeof removalBefore>

export const removeChannelKind = requestKind<ChannelRemoval, RemovalBefore>({
	...operationsKind,
	kind: 'operations.channels.remove',
	input: channelRemoval,
	before: removalBefore,
	captureBefore: async (c, input) => {
		const settings = await settingsOf(c, input)
		const current = channelOf(settings, input.channelId) ?? noChannel(input, input.channelId)
		const notified = settings.channels.some((channel) => channel.id === input.channelId && channel.notified)
		return { sourceId: settings.sourceId, current, notified, alerts: [stateOf(settings, current.alert)] }
	},
	admitBefore: async (_input, { notified }) => {
		if (notified) {
			fail(409, 'a message was queued for this webhook, and the delivery history keeps it, so it cannot be removed; ask to turn it off instead')
		}
	},
	execute: (c, input, execution, before) =>
		outcomeOf(async () => {
			await apply(c, before.sourceId, { kind: 'channel_removal', id: input.channelId, expected: expectedOf(before.current) }, execution)
			return { channelId: input.channelId, removed: true }
		}),
	follow: (c, input) => followed(c, input, { channelId: input.channelId, removed: true }, (settings) => channelOf(settings, input.channelId) === null),
	describe: (input, before) => {
		const summary = [ownText(`Remove a webhook of ${input.appId}@${input.env}`)]
		const id = { label: 'Webhook', value: agentText(input.channelId) }
		if (before === null) return { summary, facts: [id] }
		return {
			summary,
			facts: [
				id,
				{ label: 'Now', value: ownText(channelText(before.current)) },
				{
					label: 'Delivery history',
					value: ownText(
						'no message was ever queued for it. One that has a history cannot be removed, only turned off, so a message queued before you decide stops this',
					),
				},
				...before.alerts.map((state) => ({ label: 'Other webhooks of this alert', value: ownText(otherWebhooks(state, input.channelId)) })),
			],
			warnings: stopped(before, input.channelId, false),
		}
	},
})

// ── A health check ────────────────────────────────────────────────────────────

/** Maintenance, which makes the calls, runs once a minute. */
const MINUTE_SECONDS = 60
const WEEK_SECONDS = 7 * 24 * 3600
const intervalField = z.number().int().min(MINUTE_SECONDS).max(WEEK_SECONDS)
const inARow = z.number().int().min(1).max(100)

function isCheckPath(path: string): boolean {
	try {
		resolveHealthCheckUrl('https://health.invalid', path)
		return true
	} catch {
		return false
	}
}

const checkInput = z.object({
	...where,
	/** The check to change; absent, a new one is added. */
	checkId: idField.optional(),
	/** What a change leaves out stays as it is; a new check takes the values the console starts with. */
	path: z.string().max(2_000).refine(isCheckPath, 'must start with one `/` and stay on the address of the environment').optional(),
	enabled: z.boolean().optional(),
	intervalSeconds: intervalField.optional(),
	timeoutSeconds: z.number().int().min(1).max(MAX_HEALTH_TIMEOUT_MS / 1000).optional(),
	expectedStatus: z.number().int().min(200).max(599).refine((status) => status < 300 || status > 399, 'a redirect always counts as a failure')
		.optional(),
	failureThreshold: inARow.optional(),
	recoveryThreshold: inARow.optional(),
	staleAfterSeconds: intervalField.optional(),
})
type CheckInput = z.infer<typeof checkInput>

const checkBefore = z.object({
	sourceId: z.string(),
	publicOrigin: z.string().nullable(),
	current: healthCheckStateSchema.nullable(),
	/** Who is told of a failure, then of a recovery. */
	alerts: z.array(alertState),
	/** The paths of the environment's other checks that are on. */
	others: z.array(z.string()),
})
type CheckBefore = z.infer<typeof checkBefore>

function checkOf(settings: OperationsSettings, id: string): OperationsHealthCheckState | null {
	const found = settings.checks.find((check) => check.id === id)
	if (found === undefined) return null
	const { id: _, ...check } = found
	return check
}

const NEW_CHECK = 'a new health check takes `path`'
const milliseconds = (seconds: number | undefined) => (seconds === undefined ? undefined : seconds * 1000)

function nextCheck(input: CheckInput, current: OperationsHealthCheckSettings | null): OperationsHealthCheckSettings {
	const intervalMs = milliseconds(input.intervalSeconds) ?? current?.intervalMs ?? MINUTE_SECONDS * 1000
	return {
		path: input.path ?? current?.path ?? fail(400, NEW_CHECK),
		enabled: input.enabled ?? current?.enabled ?? true,
		intervalMs,
		timeoutMs: milliseconds(input.timeoutSeconds) ?? current?.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
		expectedStatus: input.expectedStatus ?? current?.expectedStatus ?? 200,
		failureThreshold: input.failureThreshold ?? current?.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD,
		recoveryThreshold: input.recoveryThreshold ?? current?.recoveryThreshold ?? DEFAULT_RECOVERY_THRESHOLD,
		staleAfterMs: milliseconds(input.staleAfterSeconds) ?? current?.staleAfterMs ?? intervalMs * 3,
	}
}

const sameCheck = (a: OperationsHealthCheckSettings, b: OperationsHealthCheckSettings | null) =>
	b !== null && healthCheckSettingsSchema.keyof().options.every((field) => a[field] === b[field])

const noCheck = (at: RequestCoordinates, id: string) => fail(409, `${at.appId}@${at.env} has no health check ${id}`)

async function checkBeforeOf(c: RequestKindContext, at: RequestCoordinates, checkId: string | undefined): Promise<CheckBefore> {
	const settings = await settingsOf(c, at)
	return {
		sourceId: settings.sourceId,
		publicOrigin: settings.publicOrigin,
		current: checkId === undefined ? null : checkOf(settings, checkId) ?? noCheck(at, checkId),
		alerts: [stateOf(settings, 'failed_check'), stateOf(settings, 'recovery')],
		others: settings.checks.filter((check) => check.enabled && check.id !== checkId).map((check) => check.path),
	}
}

export const setHealthCheckKind = requestKind<CheckInput, CheckBefore>({
	...operationsKind,
	kind: 'operations.healthChecks.set',
	input: checkInput,
	before: checkBefore,
	admit: async (_c, input) => {
		if (input.checkId === undefined && input.path === undefined) fail(400, NEW_CHECK)
	},
	captureBefore: (c, input) => checkBeforeOf(c, input, input.checkId),
	admitBefore: async (input, before) => {
		const next = nextCheck(input, before.current)
		if (sameCheck(next, before.current)) fail(409, 'the health check is set so already; nothing to approve')
		if (next.enabled && before.publicOrigin === null) fail(409, 'the environment has no public address, so the health check would never run')
	},
	execute: (c, input, execution, before) =>
		outcomeOf(async () => {
			const id = input.checkId ?? execution.operationId
			const next = nextCheck(input, before.current)
			await apply(c, before.sourceId, { kind: 'check', id, expected: before.current, next }, execution)
			return named({ ...input, checkId: id })
		}),
	follow: (c, input, execution, before) => {
		const id = input.checkId ?? execution.operationId
		const next = nextCheck(input, before.current)
		return followed(c, input, named({ ...input, checkId: id }), (settings) => {
			const now = checkOf(settings, id)
			return sameCheck(next, now) && (before.current === null || before.current.createdAt === now?.createdAt)
		})
	},
	describe: (input, before) => describeCheck(input, before),
})

const secondsText = (ms: number) => `${ms / 1000} s`

const calledAddress = (path: string) => resolveHealthCheckUrl('https://health.invalid', path).href

/** What is no longer called once a check is off, moved or gone; `others` are the paths of every check that is on then. */
function notWatched(path: string, others: readonly string[]): ApprovalRequestText {
	if (others.some((other) => calledAddress(other) === calledAddress(path))) {
		return ownText(`After the approval this health check no longer calls ${path}; another one that is on still does, with its own settings`)
	}
	return ownText(
		`After the approval nothing calls ${path}, and nobody is told when it stops answering. `
			+ (others.length === 0 ? 'The environment has no other health check that is on' : `Still called: ${others.join(', ')}`),
	)
}

const checkText = (check: OperationsHealthCheckSettings) =>
	`${check.enabled ? 'on' : 'off'}: GET ${check.path} every ${secondsText(check.intervalMs)}, expecting ${check.expectedStatus} within `
	+ `${secondsText(check.timeoutMs)}; failed after ${check.failureThreshold} in a row, healthy after ${check.recoveryThreshold}, `
	+ `out of date after ${secondsText(check.staleAfterMs)}`

const toldFacts = (alerts: readonly AlertState[]) =>
	alerts.map((state) => ({ label: `Who is told of ${ALERTS[state.alert].of}`, value: ownText(reaches(state)) }))

function describeCheck(input: CheckInput, before: CheckBefore | null): ApprovalRequestDescription {
	const verb = input.checkId === undefined ? 'Add' : input.enabled === false ? 'Turn off' : 'Change'
	const summary = [
		ownText(`${verb} a health check of ${input.appId}@${input.env}`),
		...(input.path === undefined ? [] : [ownText(', calling '), agentText(input.path)]),
	]
	const id = input.checkId === undefined ? [] : [{ label: 'Health check', value: agentText(input.checkId) }]
	if (before === null) return { summary, facts: id }
	const next = nextCheck(input, before.current)
	const url = before.publicOrigin === null ? next.path : resolveHealthCheckUrl(before.publicOrigin, next.path).href
	const unwatched = before.current?.enabled === true && (!next.enabled || calledAddress(next.path) !== calledAddress(before.current.path))
		? [notWatched(before.current.path, [...(next.enabled ? [next.path] : []), ...before.others])]
		: []
	return {
		summary,
		facts: [
			...id,
			{ label: 'What is called', value: input.path === undefined ? ownText(url) : agentText(url) },
			{
				label: 'How',
				value: ownText(
					next.enabled
						? `Operations sends a GET every ${secondsText(next.intervalMs)}, at most once a minute, over the internet and with no credentials`
						: 'nothing is called: the check is off after the approval',
				),
			},
			{
				label: 'What counts as a failure',
				value: ownText(`any answer but ${next.expectedStatus}, a redirect included, and no answer within ${secondsText(next.timeoutMs)}`),
			},
			{
				label: 'When it is raised',
				value: ownText(
					`after ${next.failureThreshold} failures in a row; it is healthy again after ${next.recoveryThreshold} successes. `
						+ `A result older than ${secondsText(next.staleAfterMs)} is shown as out of date, which tells nobody`,
				),
			},
			...toldFacts(before.alerts),
			{ label: 'Now', value: ownText(before.current === null ? 'there is no such health check' : checkText(before.current)) },
		],
		...(unwatched.length === 0 ? {} : { warnings: unwatched }),
	}
}

const checkRemoval = z.object({ ...where, checkId: idField })
type CheckRemoval = z.infer<typeof checkRemoval>

const checkRemovalBefore = checkBefore.extend({ current: healthCheckStateSchema })
type CheckRemovalBefore = z.infer<typeof checkRemovalBefore>

export const removeHealthCheckKind = requestKind<CheckRemoval, CheckRemovalBefore>({
	...operationsKind,
	kind: 'operations.healthChecks.remove',
	input: checkRemoval,
	before: checkRemovalBefore,
	captureBefore: async (c, input) => {
		const { current, ...before } = await checkBeforeOf(c, input, input.checkId)
		return { ...before, current: current ?? noCheck(input, input.checkId) }
	},
	execute: (c, input, execution, before) =>
		outcomeOf(async () => {
			await apply(c, before.sourceId, { kind: 'check_removal', id: input.checkId, expected: before.current }, execution)
			return { checkId: input.checkId, removed: true }
		}),
	follow: (c, input) => followed(c, input, { checkId: input.checkId, removed: true }, (settings) => checkOf(settings, input.checkId) === null),
	describe: (input, before) => {
		const summary = [ownText(`Remove a health check of ${input.appId}@${input.env}`)]
		const id = { label: 'Health check', value: agentText(input.checkId) }
		if (before === null) return { summary, facts: [id] }
		return {
			summary,
			facts: [
				id,
				{ label: 'Now', value: ownText(checkText(before.current)) },
				...toldFacts(before.alerts),
				{ label: 'Its history', value: ownText('every result it recorded is deleted with it and cannot be brought back') },
			],
			...(before.current.enabled ? { warnings: [notWatched(before.current.path, before.others)] } : {}),
		}
	},
})
