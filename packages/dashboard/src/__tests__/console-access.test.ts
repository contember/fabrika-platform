import type { ConsoleAccessDto } from '@fabrika/control-contract'
import type { AppDto, IamAdministrationScope } from '@fabrika/iam-contract'
import { describe, expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { grantTargets } from '../access/lib/administration'
import { type ConsoleCaller, holdsAt, mayDo, mayOpen, type NavPage, scopedRunReads, visibleSettings } from '../lib/console-access'
import { signOutUrl } from '../lib/session'
import { NoAccess, visibleNav, workspaceGate } from '../routes/_layout'

const DEPLOY = ['deploy.trigger', 'deploy.read']
const OPERATIONS = ['operations.read', 'operations.triage', 'operations.manage']
const EVERYTHING = [
	...DEPLOY,
	'app.manage',
	'namespace.manage',
	'secret.manage',
	'source.connection.manage',
	'source.workspace.read',
	'source.workspace.write',
	'source.pull-request.create',
	'access.approve',
	'mail.read',
	'mail.content.read',
	'mail.manage',
	...OPERATIONS,
]

function caller(
	access: Partial<ConsoleAccessDto>,
	iam: { iam?: IamAdministrationScope | false | null; administersPeople?: boolean | null } = {},
): ConsoleCaller {
	return {
		access: { principal: { id: 'user-1', label: 'ada@example.com' }, global: [], scopes: [], ...access },
		iam: iam.iam ?? false,
		administersPeople: iam.administersPeople ?? false,
	}
}

/** The rail as labels, section by section, the way a person reads it. */
function rail(of: ConsoleCaller): string[] {
	const { lead, sections, settings } = visibleNav(of)
	return [
		...(lead === null ? [] : [lead.label]),
		...sections.map((section) => `${section.label}: ${section.items.map((item) => item.label).join(', ')}`),
		...(settings === null ? [] : ['Settings']),
	]
}

/** The Settings page's tiles, group by group. */
function tiles(of: ConsoleCaller): string[] {
	return visibleSettings(of).map((group) => `${group.label}: ${group.pages.map((page) => page.title).join(', ')}`)
}

describe('the console shows what its caller may use', () => {
	test('a caller with no grant anywhere has no page', () => {
		expect(rail(caller({}))).toEqual([])
	})

	test('an admin of the console and of IAM sees every section', () => {
		expect(rail(caller({ global: EVERYTHING }, { iam: { kind: 'installation' } }))).toEqual([
			'Home',
			'Delivery: Applications, Fleet, Deploy runs, Approvals, Mail',
			'Access: Overview, Users, Credentials, Permissions, Audit',
			'Operations: Overview, Errors, Releases, Health',
			'Settings',
		])
		expect(tiles(caller({ global: EVERYTHING }, { iam: { kind: 'installation' } }))).toEqual([
			'Delivery: Namespaces, Provider backups, Data jurisdiction, Source connection',
			'Access: Branding, Password policy, Sign-in by e-mail, Provisioning, External applications',
			'Operations: Telemetry sources',
		])
	})

	test('an observer and a triager see only Operations', () => {
		expect(rail(caller({ global: ['operations.read'] }))).toEqual(['Operations: Overview, Errors, Releases, Health', 'Settings'])
		expect(rail(caller({ global: ['operations.read', 'operations.triage'] }))).toEqual(['Operations: Overview, Errors, Releases, Health', 'Settings'])
		expect(tiles(caller({ global: ['operations.read'] }))).toEqual(['Operations: Telemetry sources'])
	})

	test('operations.read scoped to one app still opens Operations', () => {
		const scoped = caller({ scopes: [{ type: 'app', value: 'notes', actions: ['operations.read'] }] })
		expect(mayOpen(scoped, 'operations/errors')).toBe(true)
		expect(rail(scoped)).toEqual(['Operations: Overview, Errors, Releases, Health', 'Settings'])
	})

	test('a deployer sees the deploy runs and no registry page', () => {
		expect(rail(caller({ global: DEPLOY }))).toEqual(['Delivery: Deploy runs'])
	})

	test('Fleet opens under the rule of the overview: each of the three actions globally, as Control asks for fleet.list', () => {
		const needed = ['app.manage', 'deploy.read', 'namespace.manage']
		expect(workspaceGate(caller({ global: needed }), '/fleet')).toEqual({ kind: 'page' })
		for (const missing of needed) {
			expect(workspaceGate(caller({ global: needed.filter((action) => action !== missing) }), '/fleet')).toEqual({ kind: 'not-available' })
		}
		expect(mayOpen(caller({ scopes: [{ type: 'app', value: 'notes', actions: needed }] }), 'fleet')).toBe(false)
	})

	test('an operator sees deploy runs and Operations, and no overview, which needs the registry', () => {
		expect(rail(caller({ global: [...DEPLOY, ...OPERATIONS] }))).toEqual([
			'Delivery: Deploy runs',
			'Operations: Overview, Errors, Releases, Health',
			'Settings',
		])
	})

	test('an IAM administrator with no console role sees Access, Approvals (its grant requests) and the IAM settings, and an application administrator sees People and Approvals (its own requests)', () => {
		expect(rail(caller({}, { iam: { kind: 'installation' } }))).toEqual([
			'Delivery: Approvals',
			'Access: Overview, Users, Credentials, Permissions, Audit',
			'Settings',
		])
		expect(tiles(caller({}, { iam: { kind: 'installation' } }))).toEqual([
			'Access: Branding, Password policy, Sign-in by e-mail, Provisioning, External applications',
		])
		expect(rail(caller({}, { administersPeople: true }))).toEqual(['Delivery: Approvals', 'Your applications: People'])
	})

	test('a user administrator sees the Users of Access, no other Access page, and Approvals for grant requests (ADR-0058, ADR-0083)', () => {
		for (const scope of [{ kind: 'users', apps: null }, { kind: 'users', apps: ['crm@prod'] }] as const) {
			expect(rail(caller({}, { iam: scope }))).toEqual(['Delivery: Approvals', 'Access: Users'])
			expect(mayOpen(caller({}, { iam: scope }), 'access/credentials')).toBe(false)
			expect(mayOpen(caller({}, { iam: scope }), 'access/external-apps')).toBe(false)
		}
	})

	test('Mail opens for mail.read in any scope, and only for it', () => {
		expect(rail(caller({ global: ['mail.read'] }))).toEqual(['Delivery: Mail'])
		expect(tiles(caller({ global: ['mail.read'] }))).toEqual([])
		expect(mayOpen(caller({ scopes: [{ type: 'app', value: 'notes', actions: ['mail.read'] }] }), 'mail')).toBe(true)
		expect(mayOpen(caller({ global: ['mail.manage', 'mail.content.read'] }), 'mail')).toBe(false)
	})

	test('a deployer or a mail reader has no Settings: no tile opens for them', () => {
		for (const global of [DEPLOY, ['mail.read']]) {
			expect(mayOpen(caller({ global }), 'settings')).toBe(false)
			expect(workspaceGate(caller({ global }), '/settings')).toEqual({ kind: 'not-available' })
		}
	})

	test('a page moved under Settings keeps its address and its own rule', () => {
		const observer = caller({ global: ['operations.read'] })
		expect(workspaceGate(observer, '/operations/sources')).toEqual({ kind: 'page' })
		expect(workspaceGate(observer, '/settings')).toEqual({ kind: 'page' })
		// Settings opens for them, but Namespaces is still refused: the gate reads the page's rule, not Settings'.
		expect(workspaceGate(observer, '/namespaces')).toEqual({ kind: 'not-available' })
		expect(workspaceGate(observer, '/settings/source')).toEqual({ kind: 'not-available' })
		const iamAdmin = caller({}, { iam: { kind: 'installation' } })
		expect(workspaceGate(iamAdmin, '/access/external-apps')).toEqual({ kind: 'page' })
		expect(workspaceGate(iamAdmin, '/settings/source')).toEqual({ kind: 'not-available' })
	})

	test('a data reader who cannot open the overview starts on Data; whoever opens the overview has no Data in the rail', () => {
		const anywhere = [
			caller({ global: ['data.read'] }),
			caller({ scopes: [{ type: 'app', value: 'notes', actions: ['data.read'] }] }),
			caller({ scopes: [{ type: 'environment', value: 'prod', actions: ['data.read'] }] }),
		]
		for (const reader of anywhere) {
			expect(rail(reader)).toEqual(['Delivery: Data'])
			expect(workspaceGate(reader, '/')).toEqual({ kind: 'redirect', to: 'data' })
			expect(workspaceGate(reader, '/data')).toEqual({ kind: 'page' })
		}
		// Data is where a caller starts only when nothing else opens to them, wherever the rail lists it.
		const starts: [string[], string][] = [[DEPLOY, 'runs'], [['operations.read'], 'operations'], [['namespace.manage'], 'settings']]
		for (const [actions, start] of starts) {
			for (const global of [actions, [...actions, 'data.read']]) {
				expect(workspaceGate(caller({ global }), '/')).toEqual({ kind: 'redirect', to: start })
			}
		}
		expect(rail(caller({ global: [...DEPLOY, 'data.read'] }))).toEqual(['Delivery: Deploy runs, Data'])

		const admin = caller({ global: [...EVERYTHING, 'data.read'] })
		expect(rail(admin)[1]).toBe('Delivery: Applications, Fleet, Deploy runs, Approvals, Mail')
		expect(workspaceGate(admin, '/data')).toEqual({ kind: 'page' })

		const manager = caller({ global: ['data.manage', 'data.content.read', 'deploy.read'] })
		expect(rail(manager)).toEqual(['Delivery: Deploy runs'])
		expect(workspaceGate(manager, '/data')).toEqual({ kind: 'not-available' })
	})

	test('a part nobody answered for is shown, so its own page reports the outage', () => {
		const unknown: ConsoleCaller = { access: null, iam: null, administersPeople: null }
		const pages: NavPage[] = ['index', 'apps', 'fleet', 'runs', 'mail', 'data', 'settings', 'access/users', 'operations', 'people']
		expect(pages.every((page) => mayOpen(unknown, page))).toBe(true)
	})
})

describe('the grant form offers what the caller may grant (ADR-0058)', () => {
	const apps: AppDto[] = [
		{ id: 'vozka', displayName: 'Console', installation: true },
		{ id: 'propustka', displayName: 'Access', installation: true },
		{ id: 'crm@prod', displayName: 'CRM', installation: false },
		{ id: 'notes@prod', displayName: null, installation: false },
	]
	const ids = (targets: { apps: AppDto[] }) => targets.apps.map((app) => app.id)

	test('an installation administrator gets every app and the cross-app option', () => {
		const targets = grantTargets(apps, { kind: 'installation' })
		expect([ids(targets), targets.crossApp]).toEqual([['vozka', 'propustka', 'crm@prod', 'notes@prod'], true])
	})

	test("a user administrator gets the applications in its scope, never the installation's own, never cross-app", () => {
		const everywhere = grantTargets(apps, { kind: 'users', apps: null })
		expect([ids(everywhere), everywhere.crossApp]).toEqual([['crm@prod', 'notes@prod'], false])
		expect(ids(grantTargets(apps, { kind: 'users', apps: ['crm@prod', 'vozka'] }))).toEqual(['crm@prod'])
	})
})

describe('an action at an application environment', () => {
	const access: ConsoleAccessDto = {
		principal: null,
		global: ['deploy.read'],
		scopes: [
			{ type: 'app', value: 'notes', actions: ['deploy.trigger'] },
			{ type: 'environment', value: 'stage', actions: ['deploy.trigger', 'operations.triage'] },
		],
	}

	test('is held globally, at the app, or at the environment', () => {
		expect(holdsAt(access, 'deploy.read', { app: 'blog', env: 'prod' })).toBe(true)
		expect(holdsAt(access, 'deploy.trigger', { app: 'notes', env: 'prod' })).toBe(true)
		expect(holdsAt(access, 'deploy.trigger', { app: 'blog', env: 'stage' })).toBe(true)
		expect(holdsAt(access, 'deploy.trigger', { app: 'blog', env: 'prod' })).toBe(false)
	})

	test('is offered when access is unknown', () => {
		expect(mayDo(null, 'deploy.trigger', { app: 'blog', env: 'prod' })).toBe(true)
		expect(mayDo(access, 'operations.triage')).toBe(true)
		expect(mayDo(access, 'operations.manage')).toBe(false)
	})

	test('a scoped run reader starts filtered to what it reads', () => {
		const scoped: ConsoleAccessDto = {
			principal: null,
			global: [],
			scopes: [{ type: 'app', value: 'notes', actions: ['deploy.read'] }, { type: 'environment', value: 'stage', actions: ['deploy.read'] }],
		}
		expect(scopedRunReads(scoped)).toEqual({ apps: ['notes'], environments: ['stage'] })
	})
})

test('the no-access page names who is signed in and offers signing in as someone else', () => {
	const markup = renderToStaticMarkup(createElement(NoAccess, {
		session: {
			...caller({}),
			principal: { id: 'user-1', label: 'ada@example.com' },
			signOutUrl: signOutUrl('https://iam.example.com'),
			secondFactorUrl: null,
			passkeysUrl: null,
		},
	}))
	expect(markup).toContain('You have no access to this console yet')
	expect(markup).toContain('<strong title="user-1">ada@example.com</strong>')
	expect(markup).toContain('Ask an administrator to grant you a role.')
	expect(markup).toContain('href="https://iam.example.com/auth/logout?redirect=')
})
