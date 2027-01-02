// One change of an application's settings that a person approved in Control (`OperationsSettingsChange`), made as that
// person over this service's own checks. The write itself carries what it expects, so a later change is never undone.

import {
	canonicalWebhookTarget,
	isValidWebhookTarget,
	type OperationsChannelState,
	type OperationsSettingsChange,
} from '@fabrika/operations-contract/settings'
import { sha256Hex } from '../ingest.js'
import type { NotificationChannelRow } from '../repositories.js'
import { visibleSource } from './access.js'
import { deleteRefusedByHistory } from './alerts.js'
import type { OperationsOperatorOptions } from './context.js'
import { badRequest, OperatorRequestError } from './errors.js'

export async function applySettingsChange(sourceId: string, change: OperationsSettingsChange, options: OperationsOperatorOptions): Promise<null> {
	const source = await visibleSource(sourceId, 'operations.manage', options)
	if (source.origin !== 'control') throw badRequest('only the settings of an application are changed this way')
	if (source.enabled !== 1 || !(await write(sourceId, change, options))) {
		throw new OperatorRequestError(409, 'the setting changed since the page was shown, so nothing was written')
	}
	await options.auth.audit(auditOf(sourceId, change))
	return null
}

async function write(sourceId: string, change: OperationsSettingsChange, options: OperationsOperatorOptions): Promise<boolean> {
	const { alerts } = options.repositories
	switch (change.kind) {
		case 'spike':
			return alerts.replaceConfig(sourceId, change.expected, change.next)
		case 'rule':
			return alerts.replaceRule(sourceId, change.alert, change.expected, change.next)
		case 'channel': {
			const { alert, enabled, target } = change.next
			if (target !== null && !isValidWebhookTarget(target)) throw badRequest('target must be a public HTTPS URL without credentials or a fragment')
			const next = { scope: alert, enabled }
			if (change.expected === null) {
				if (target === null) throw badRequest('target is required')
				return alerts.createChannel({ id: change.id, sourceId, type: 'webhook', ...next, target })
			}
			const current = await expectedChannel(sourceId, change.id, change.expected, options)
			return current !== null && alerts.replaceChannel(current, { ...next, target: target ?? current.target })
		}
		case 'channel_removal': {
			const current = await expectedChannel(sourceId, change.id, change.expected, options)
			if (current === null) return false
			const outcome = await alerts.deleteChannel(sourceId, change.id, current)
			if (outcome === 'notified') throw deleteRefusedByHistory()
			return outcome === 'deleted'
		}
		case 'check':
			return options.health.replaceCheck({ id: change.id, sourceId }, change.expected, change.next)
		case 'check_removal':
			return options.health.deleteCheck(sourceId, change.id, change.expected)
	}
}

/**
 * The channel as stored, or null when it is not what was expected. SQL has no digest, so the target is compared here;
 * the write then holds on the very row this read.
 */
async function expectedChannel(
	sourceId: string,
	id: string,
	expected: OperationsChannelState,
	options: OperationsOperatorOptions,
): Promise<NotificationChannelRow | null> {
	const channel = (await options.repositories.alerts.listChannels(sourceId)).find((row) => row.id === id)
	if (channel === undefined || channel.type !== 'webhook' || channel.scope !== expected.alert || (channel.enabled === 1) !== expected.enabled) {
		return null
	}
	return (await sha256Hex(canonicalWebhookTarget(channel.target))) === expected.targetDigest ? channel : null
}

/** The console's own audit events, so one action names one thing whichever way it was made. */
function auditOf(sourceId: string, change: OperationsSettingsChange) {
	const write = 'expected' in change && change.expected === null ? 'create' : 'update'
	switch (change.kind) {
		case 'spike':
			return { action: 'operations.alert.spike', resourceType: 'operations_source', resourceId: sourceId }
		case 'rule':
			return { action: 'operations.alert.rule', resourceType: 'operations_source', resourceId: sourceId }
		case 'channel':
			return { action: `operations.alert_channel.${write}`, resourceType: 'operations_alert_channel', resourceId: change.id }
		case 'channel_removal':
			return { action: 'operations.alert_channel.delete', resourceType: 'operations_alert_channel', resourceId: change.id }
		case 'check':
			return { action: `operations.health_check.${write}`, resourceType: 'operations_health_check', resourceId: change.id }
		case 'check_removal':
			return { action: 'operations.health_check.delete', resourceType: 'operations_health_check', resourceId: change.id }
	}
}
