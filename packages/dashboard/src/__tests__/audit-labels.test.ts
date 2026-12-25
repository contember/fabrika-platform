// Control's audit events read as what happened, in the console's words, on the overview and the audit pages.

import { STRICT_POLICY, STRICT_SETTINGS } from '@fabrika/control-contract'
import { IAM_APP_ID, type PrincipalListItem } from '@fabrika/iam-contract'
import { describe, expect, test } from 'bun:test'
import { auditActionLabel, auditSubject, controlAuditSubject, grantHolderIds, protectionChanges, resourceTypeLabel } from '../access/lib/audit-labels'
import { categoryLabel, modeLabel } from '../lib/environment-protection'
import { filtersReadAction, includesReads } from '../lib/iam'

describe("Control's audit events", () => {
	test('each action Control audits has a label, not its code', () => {
		for (
			const action of [
				'app.create',
				'app.delete',
				'app.owner.set',
				'app.env.upsert',
				'app.env.delete',
				'app.secret.upsert',
				'app.secret.set',
				'app.var.upsert',
				'deploy.trigger',
				'access.approve',
				'access.protect',
				'data.backups.schedule',
				'namespace.republish',
				'source.connection.connected',
				'source.workspace.commit',
				'dev.bind',
			]
		) {
			expect(auditActionLabel(action)).not.toBe(action)
		}
		expect(auditActionLabel('app.secret.upsert')).toBe('Secret set')
		expect(auditActionLabel('access.protect')).toBe('Approval rules changed')
	})

	test('what an event did, where its metadata says', () => {
		expect(auditActionLabel('deploy.trigger', { appId: 'notes', env: 'prod', cancelled: true })).toBe('Deploy cancelled')
		expect(auditActionLabel('deploy.trigger', { appId: 'notes', env: 'prod', trigger: 'manual' })).toBe('Deploy started')
		expect(auditActionLabel('access.approve', { decision: 'reject' })).toBe('Change rejected')
		expect(auditActionLabel('access.approve', { decision: 'approve', partial: true })).toBe('Change approved by the first of two')
		expect(auditActionLabel('access.protect', { from: false, to: true })).toBe('Approval turned on')
		expect(auditActionLabel('access.protect', { from: true, to: true })).toBe('Approval rules changed')
		expect(auditActionLabel('data.backups.schedule', { daily: false })).toBe('Daily backups turned off')
		expect(auditActionLabel('app.env.mcp', { mcp: 'cli', previous: 'off' })).toBe('Tools for AI agents turned on')
		expect(auditActionLabel('app.env.mcp', { mcp: 'off', previous: 'cli' })).toBe('Tools for AI agents turned off')
		expect(auditActionLabel('app.env.mcp', { mcp: 'cli', previous: 'cli' })).toBe('Tools for AI agents published again')
		expect(auditActionLabel('app.env.mcp', { mcp: 'later' })).toBe('Tools for AI agents changed')
		expect(auditActionLabel('apps.secrets.put', { state: 'failed' })).toBe('Approved request: secret set (failed)')
		// Metadata of another shape keeps the action's own label.
		expect(auditActionLabel('access.approve', 'not an object')).toBe('Approval decided')
	})

	test('an unknown action keeps its code, so it can still be found in the audit log', () => {
		expect(auditActionLabel('control.something.new')).toBe('control.something.new')
	})

	test("an approved request's execution says when it failed or its outcome is unknown", () => {
		expect(auditActionLabel('apps.secrets.put', { state: 'unknown' })).toBe('Approved request: secret set (outcome unknown)')
	})

	test("a suspension reads from its data operation's state whether the mode took effect", () => {
		expect(auditActionLabel('app.env.suspend', { mode: 'closed', operationId: 'op-1', state: 'succeeded' })).toBe('Environment taken offline')
		expect(auditActionLabel('app.env.suspend', { mode: 'closed', operationId: 'op-1', state: 'failed' })).toBe('Taking the environment offline failed')
		expect(auditActionLabel('app.env.suspend', { mode: 'closed', operationId: 'op-1', state: 'running' })).toBe(
			'Environment going offline, not yet confirmed',
		)
		expect(auditActionLabel('app.env.resume', { mode: 'open', operationId: null })).toBe('Environment back online')
		expect(auditActionLabel('app.env.resume', { mode: 'open', operationId: 'op-2', state: 'failed' })).toBe(
			'Bringing the environment back online failed',
		)
	})

	test('a deploy a non-person asked for reads as requested; every request kind Control executes has a label', () => {
		expect(auditActionLabel('deploy.trigger', { appId: 'notes', env: 'prod', requested: true })).toBe('Deploy requested')
		expect(auditActionLabel('vault.delete', { state: 'executed' })).toBe('Approved request: secret deleted')
		expect(auditActionLabel('apps.environments.resume', { state: 'failed' })).toBe('Approved request: environment back online (failed)')
	})

	test("the subject is the environment, secret or variable the event's id names, else the application and environment of its metadata", () => {
		const event = (resourceType: string, resourceId: string | null, metadata: unknown = null) => ({ resourceType, resourceId, metadata })
		expect(controlAuditSubject(event('app_env', 'notes/prod'))).toBe('notes / prod')
		expect(controlAuditSubject(event('app_secret', 'notes/prod/PAYMENT_API_KEY', { name: 'PAYMENT_API_KEY', env: 'prod' }))).toBe(
			'notes / prod · PAYMENT_API_KEY',
		)
		expect(controlAuditSubject(event('app_var', 'notes/*/LOG_LEVEL'))).toBe('notes / all environments · LOG_LEVEL')
		expect(controlAuditSubject(event('run', 'run-1', { appId: 'notes', env: 'prod', decision: 'approve' }))).toBe('notes / prod')
		expect(controlAuditSubject(event('app', 'notes'))).toBeNull()
		// One field of another type keeps the others.
		expect(controlAuditSubject(event('workspace', 'ws-1', { appId: 'notes', env: 'test', state: 'succeeded', partial: 'yes' }))).toBe('notes / test')
		// An id of another shape is not guessed at.
		expect(controlAuditSubject(event('app_secret', 'notes/prod'))).toBeNull()
		expect(controlAuditSubject(event('run', 'run-1', null))).toBeNull()
	})
})

describe("IAM's grant changes and Control's approval rules, in words", () => {
	const people = new Map<string, PrincipalListItem>([['p-alice', principal('p-alice', 'alice@example.test')]])
	const grant = (action: string, metadata: unknown, app = IAM_APP_ID) => ({
		id: 'e1',
		requestId: 'r1',
		principalId: 'p-admin',
		principalLabel: 'p-admin',
		credentialId: null,
		app,
		action,
		resourceType: 'grant',
		resourceId: '01a21e61-d433-7060-bc17-66a2eabe9274',
		diff: null,
		metadata,
		createdAt: 0,
	})

	test('a grant names its role, place and holder, never its id', () => {
		const added = grant('iam.grant.create', { principalId: 'p-alice', roleKey: 'admin', scopeType: null, scopeValue: null, app: 'notes@prod' })
		expect(auditSubject(added, people)).toBe('Admin at notes / prod for alice@example.test')
		const scoped = grant('iam.grant.revoke', { principalId: 'p-bob', roleKey: 'editor', scopeType: 'project', scopeValue: 'p1', app: 'notes@prod' })
		// A holder the page could not read keeps its id.
		expect(auditSubject(scoped, people)).toBe('editor in project p1 at notes / prod for p-bob')
		expect(grantHolderIds([added, scoped, grant('iam.principal.disable', { principalId: 'p-carol' })])).toEqual(['p-alice', 'p-bob'])
	})

	test("an application with a display name reads by it, so the console's own app is Console, not its id", () => {
		const onConsole = grant('iam.grant.create', { principalId: 'p-alice', roleKey: 'operator', app: 'console-app' })
		expect(auditSubject(onConsole, people)).toBe('operator at console-app for alice@example.test')
		expect(auditSubject(onConsole, people, new Map([['console-app', 'Console']]))).toBe('operator at Console for alice@example.test')
	})

	test('a resource type reads as words, and one not listed loses its underscores', () => {
		expect(resourceTypeLabel('app_env')).toBe('environment')
		expect(resourceTypeLabel('grant_request')).toBe('access request')
		expect(resourceTypeLabel('some_new_thing')).toBe('some new thing')
	})

	test("a revoke that names no application takes the event's, unless the event is IAM's own", () => {
		const delegated = grant('iam.grant.revoke', { principalId: 'p-alice', roleKey: 'editor', delegated: true }, 'notes@prod')
		expect(auditSubject(delegated, people)).toBe('editor at notes / prod for alice@example.test')
		// An administrator's revoke recorded before IAM named the grant's application: no place is better than IAM's id.
		const older = grant('iam.grant.revoke', { principalId: 'p-alice', roleKey: 'admin', scopeType: null, scopeValue: null })
		expect(auditSubject(older, people)).toBe('Admin for alice@example.test')
		expect(auditSubject(grant('iam.grant.revoke', { principalId: 'p-alice', roleKey: 'admin', app: null }), people)).toBe(
			'Admin at every application for alice@example.test',
		)
		const inline = grant('iam.grant.create', { principalId: 'p-alice', roleKey: null, permissions: [{ action: 'notes.read' }], app: null })
		expect(auditSubject(inline, people)).toBe('custom permissions at every application for alice@example.test')
	})

	test('every action IAM audits reads as words', () => {
		for (
			const action of ['iam.grant.request', 'iam.grant.request.reject', 'iam.passkey.register', 'iam.terminal.enrol', 'iam.password_policy.update']
		) {
			expect(auditActionLabel(action)).not.toBe(action)
		}
	})

	test('a grant revoked with the passkey that confirmed it names why; another reason reads as a plain disconnect', () => {
		expect(auditActionLabel('iam.oauth.grant.revoke', { reason: 'passkey_reset' })).toBe('Connected client disconnected: passkeys reset')
		expect(auditActionLabel('iam.oauth.grant.revoke', { reason: 'passkey_removed', passkeyId: 'pk-1' })).toBe(
			'Connected client disconnected: passkey removed',
		)
		expect(auditActionLabel('iam.oauth.grant.revoke', { reason: 'administrator' })).toBe('Connected client disconnected')
	})

	test('an approval-rules change names each rule it moved and the settings beside them', () => {
		const event = {
			action: 'access.protect',
			metadata: {
				appId: 'notes',
				env: 'prod',
				from: true,
				to: true,
				policyFrom: { ...STRICT_POLICY },
				policyTo: { ...STRICT_POLICY, secrets: 'off' },
				settingsFrom: { ...STRICT_SETTINGS },
				settingsTo: { ...STRICT_SETTINGS, requestTtlHours: 72 },
			},
		}
		const changes = protectionChanges(event)
		expect(changes).toEqual([
			`${categoryLabel('secrets')}: ${modeLabel(STRICT_POLICY.secrets)} → ${modeLabel('off')}`,
			`Hours a request waits for a decision: ${STRICT_SETTINGS.requestTtlHours} h → 72 h`,
		])
		const feed = auditSubject({ ...grant('access.protect', event.metadata), resourceType: 'app_env', resourceId: 'notes/prod' }, people)
		expect(feed).toBe(`notes / prod · ${changes[0]} (and 1 more)`)
		// A record from before Control wrote the policy says only where.
		expect(protectionChanges({ action: 'access.protect', metadata: { from: false, to: true } })).toEqual([])
	})
})

function principal(id: string, label: string): PrincipalListItem {
	return {
		id,
		label,
		type: 'user',
		email: null,
		externalId: null,
		status: 'active',
		affiliation: 'internal',
		createdAt: 0,
	}
}

describe("the audit page's reads", () => {
	test('are left out by default, and listed when asked for or when the action filter names a read', () => {
		expect(includesReads({})).toBe(false)
		expect(includesReads({ reads: 'include' })).toBe(true)
		expect(includesReads({ action: ' iam.admin.access ' })).toBe(true)
		expect(includesReads({ action: 'iam.grant.create' })).toBe(false)
		// With a read named in the action filter, a toggle of `reads` would change nothing, so the page offers none.
		expect(filtersReadAction('iam.admin.access')).toBe(true)
		expect(filtersReadAction(undefined)).toBe(false)
	})
})
