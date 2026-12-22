// A manual deploy asks first and names what it builds, where, what it replaces, and whether a person may have to approve.

import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { DeployDialog, manualDeployRef } from '../components/app/DeployButton'
import { repositoryOrder } from '../routes/apps/new'

const APP = { id: 'notes', defaultBranch: 'main' }
const dialog = (
	env: { env: string; triggerRef: string | null; protected: boolean; publishedRunId?: string | null },
	running: string | null,
) =>
	renderToStaticMarkup(
		<DeployDialog
			app={APP}
			env={{ publishedRunId: 'run-published', ...env }}
			running={running}
			onConfirm={async () => undefined}
			onClose={() => undefined}
		/>,
	)

describe('the deploy confirmation', () => {
	test('builds what Control builds: a concrete trigger ref, else the default branch, never a pattern', () => {
		expect(manualDeployRef(APP, { triggerRef: null })).toEqual({ kind: 'branch', name: 'main' })
		expect(manualDeployRef(APP, { triggerRef: 'refs/heads/deploy/prod' })).toEqual({ kind: 'branch', name: 'deploy/prod' })
		expect(manualDeployRef(APP, { triggerRef: 'refs/tags/v1.2.0' })).toEqual({ kind: 'tag', name: 'v1.2.0' })
		expect(manualDeployRef(APP, { triggerRef: 'refs/tags/v*' })).toEqual({ kind: 'branch', name: 'main' })
	})

	test('names the ref, the environment and the commit it replaces', () => {
		const html = dialog({ env: 'staging', triggerRef: null, protected: false }, 'abc1234'.padEnd(40, 'f'))
		expect(html).toContain('role="dialog"')
		expect(html).toContain('the newest commit of <code>main</code>')
		expect(html).toContain('<strong>staging</strong>')
		expect(html).toContain('replacing <code>abc1234</code>, which runs there now.')
		expect(html).toContain('Deploy to staging</button>')
		expect(html).not.toContain('is protected')
	})

	test('says nothing is replaced where nothing is published, and only claims "what runs there" where a run is', () => {
		const html = dialog({ env: 'staging', triggerRef: null, protected: false, publishedRunId: null }, null)
		expect(html).toContain('where nothing is published yet.')
		expect(html).not.toContain('replacing')
		// A published run whose commit the page could not read is still something running there.
		expect(dialog({ env: 'staging', triggerRef: null, protected: false }, null)).toContain('replacing what runs there now.')
	})

	test('says a protected environment may hold the deploy for a person', () => {
		const html = dialog({ env: 'prod', triggerRef: null, protected: true }, null)
		expect(html).toContain('replacing what runs there now.')
		expect(html).toContain('prod is protected')
		expect(html).toContain('waits on Approvals until a person')
	})
})

describe('the onboarding repository list', () => {
	test('lists what can be registered first, then registered repositories, archived ones last, keeping GitHub order within each', () => {
		const repository = (name: string, appIds: string[], archived = false) => ({
			owner: 'example-org',
			name,
			repoUrl: `https://github.com/example-org/${name}`,
			defaultBranch: 'main',
			private: true,
			archived,
			appIds,
		})
		const ordered = repositoryOrder([
			repository('a', ['a']),
			repository('old', [], true),
			repository('b', []),
			repository('c', ['c']),
			repository('d', []),
		])
		expect(ordered.map((entry) => entry.name)).toEqual(['b', 'd', 'a', 'c', 'old'])
	})
})
