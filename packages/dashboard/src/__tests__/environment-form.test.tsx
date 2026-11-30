// The environment form offers a placement only while Control would accept a change of it.

import { STRICT_POLICY, STRICT_SETTINGS } from '@fabrika/control-contract'
import { describe, expect, test } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { EnvironmentForm, placementFixed } from '../components/app-detail/EnvironmentForm'
import type { AppEnvDto, DeploymentNamespaceDto } from '../lib/api'

const test_: AppEnvDto = {
	appId: 'notes',
	env: 'test',
	kind: 'standard',
	domain: null,
	publicOrigin: null,
	crossOrigins: [],
	triggerRef: 'refs/heads/main',
	authoring: false,
	protected: false,
	approvalCategories: [],
	approvalPolicy: STRICT_POLICY,
	approvalSettings: STRICT_SETTINGS,
	publishedRunId: null,
	deviationSubjects: [],
	surface: [],
	namespaceId: 'apps-test',
	provider: 'zerops',
	target: { provider: 'zerops', version: 1, payload: {} },
	artifact: { provider: 'zerops', version: 3, payload: {} },
	createdAt: 0,
}

const form = (initial: AppEnvDto, deployed: boolean | null = false) =>
	renderToStaticMarkup(
		<EnvironmentForm
			appId="notes"
			initial={initial}
			deployed={deployed}
			existing={[initial]}
			provider="zerops"
			namespaces={[] satisfies DeploymentNamespaceDto[]}
			onDone={() => {}}
			onCancel={() => {}}
		/>,
	)

describe('environment placement', () => {
	test('an environment that never deployed offers the placement to change', () => {
		expect(placementFixed(test_, false)).toBeNull()
		expect(form(test_)).toMatch(/<select[^>]*id="[^"]*-placement"/)
	})

	test('after a succeeded deploy the placement is shown, not offered, with why', () => {
		const html = form(test_, true)
		expect(html).not.toMatch(/<select[^>]*id="[^"]*-placement"/)
		expect(html).toMatch(/<output id="[^"]*-placement"[^>]*><code>apps-test<\/code><\/output>/)
		expect(html).toContain(placementFixed(test_, true) ?? 'a reason')
	})

	test('a published run whose deploy failed, or runs that cannot be read, still offer the placement', () => {
		// Control publishes a run before its deploy finishes, so only a succeeded run fixes the placement.
		const published = { ...test_, publishedRunId: '01a21e2a-0000-7000-8000-000000000000' }
		expect(form(published, false)).toMatch(/<select[^>]*id="[^"]*-placement"/)
		expect(form(published, null)).toMatch(/<select[^>]*id="[^"]*-placement"/)
	})

	test('an offline environment keeps its placement until it is back online', () => {
		expect(placementFixed({ ...test_, suspendedAt: 1 }, null)).not.toBeNull()
	})

	test('the provider configuration is a technical detail, folded', () => {
		expect(form(test_)).toMatch(
			/<details class="disclosure"><summary><span class="disclosure-title">Technical details<\/span><\/summary><p class="hint">Provider configuration: zerops, artifact version 3/,
		)
	})
})
