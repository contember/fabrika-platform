import { Link } from '@buzola/router'
import { type ReactNode, useId } from 'react'
import type { DeploymentNamespaceDto, DeploymentNamespaceListResponse, DeploymentNamespaceOperatorDto } from '../../lib/api'
import { BrandMark, Icon } from '../Icon'
import { StatusLamp } from '../Status'

/** Where a step of the getting-started path stands: settled, the one to take now, under way, failed, or still ahead. */
export type StepState = 'done' | 'current' | 'running' | 'failed' | 'later'

export interface WelcomeStep {
	title: string
	state: StepState
	note: ReactNode
	action?: ReactNode
}

/**
 * The getting-started path of an installation with no application: what is done, what is next, and the one constructive
 * step. `namespaces` is null when they could not be read; the path then offers the namespaces page, not a guess. A
 * provider without operator-managed namespaces (Cloudflare: `operator` null) places an application without one, so its
 * path has no namespace step and onboarding is next.
 */
export function welcomeSteps(namespaces: Pick<DeploymentNamespaceListResponse, 'items' | 'operator'> | null): WelcomeStep[] {
	const items = namespaces?.items ?? null
	const namespace = namespaces !== null && namespaces.operator === null && namespaces.items.length === 0
		? null
		: namespaceStep(items, namespaces?.operator ?? null)
	const appReady = namespace === null || namespace.state === 'done'
	return [
		{ title: 'Install fabrika', state: 'done', note: 'The console, sign-in and the deploy pipeline are running.' },
		...(namespace === null ? [] : [namespace]),
		{
			title: 'Onboard an application',
			state: appReady ? 'current' : 'later',
			note: namespace === null
				? 'Point fabrika at a GitHub repository and register the application.'
				: 'Point fabrika at a GitHub repository and choose the namespace it deploys into.',
			action: appReady
				? (
					<Link to="apps/new" className="btn primary">
						<Icon name="plus" />New application
					</Link>
				)
				: undefined,
		},
		{ title: 'Ship the first release', state: 'later', note: 'A push to its branch deploys it. Deploys, errors and health then fill this page.' },
	]
}

/** The namespace step, from the namespaces and what the provider offers to provision; `items` null when unread. */
function namespaceStep(items: readonly DeploymentNamespaceDto[] | null, operator: DeploymentNamespaceOperatorDto | null): WelcomeStep {
	const ready = items?.filter((namespace) => namespace.state === 'ready') ?? []
	const underway = items?.find((namespace) => namespace.state === 'pending' || namespace.state === 'provisioning')
	const failed = items?.find((namespace) => namespace.state === 'failed')
	return items === null
		? {
			title: 'Provision a namespace',
			state: 'current',
			note: 'Namespaces could not be read. Check them before onboarding an application.',
			action: <Link to="namespaces" className="btn">See namespaces</Link>,
		}
		: ready.length > 0
		? {
			title: 'Provision a namespace',
			state: 'done',
			note: ready.length === 1
				? (
					<>
						<code>{ready[0]?.id}</code> is ready for applications.
					</>
				)
				: `${ready.length} namespaces are ready for applications.`,
			action: <Link to="namespaces">Namespaces</Link>,
		}
		: underway !== undefined
		? {
			title: 'Provision a namespace',
			state: 'running',
			note: (
				<>
					<code>{underway.id}</code> is being provisioned. The next step opens when it is ready.
				</>
			),
			action: <Link to="namespaces/detail" params={{ id: underway.id }} className="btn">View progress</Link>,
		}
		: failed !== undefined
		? {
			title: 'Provision a namespace',
			state: 'failed',
			note: (
				<>
					<code>{failed.id}</code> failed to provision and needs repair.
				</>
			),
			action: <Link to="namespaces/detail" params={{ id: failed.id }} className="btn">View namespace</Link>,
		}
		: operator === null || operator.presets.length === 0
		// No preset to provision from: the namespaces page says why, rather than a create form that cannot be used.
		? {
			title: 'Provision a namespace',
			state: 'current',
			note: 'This installation offers no namespace to provision yet.',
			action: <Link to="namespaces" className="btn">See namespaces</Link>,
		}
		: {
			title: 'Provision a namespace',
			state: 'current',
			note: 'A namespace is the area on the provider where applications run. Start with one for production.',
			action: (
				<Link to="namespaces/create" className="btn primary">
					<Icon name="plus" />Provision a namespace
				</Link>
			),
		}
}

const STATE_LABEL: Record<StepState, string> = {
	done: 'Done',
	current: 'Next',
	running: 'In progress',
	failed: 'Failed',
	later: 'Not started',
}

function StepMark({ state, index }: { state: StepState; index: number }) {
	if (state === 'done') return <Icon name="check" size={15} />
	if (state === 'running') return <StatusLamp lamp="run" />
	if (state === 'failed') return <StatusLamp lamp="stop" />
	return <>{index + 1}</>
}

export function Welcome({ namespaces }: { namespaces: Pick<DeploymentNamespaceListResponse, 'items' | 'operator'> | null }) {
	const titleId = useId()
	const steps = welcomeSteps(namespaces)
	const done = steps.filter((step) => step.state === 'done').length
	return (
		<section className="welcome" aria-labelledby={titleId}>
			<div className="welcome-copy">
				<p className="welcome-eyebrow">Getting started · {done} of {steps.length} done</p>
				<h2 id={titleId} className="welcome-title">Build. Run. Scale.</h2>
				<p className="welcome-lede">
					fabrika takes an application from a git push to a running service behind one gate, and keeps watch on it afterwards.
				</p>
				<ol className="welcome-steps">
					{steps.map((step, index) => (
						<li key={step.title} className={`welcome-step is-${step.state}`}>
							<span className="welcome-step-mark">
								<StepMark state={step.state} index={index} />
							</span>
							<div className="welcome-step-text">
								<h3>
									{step.title}
									<span className="sr-only">:{STATE_LABEL[step.state]}</span>
								</h3>
								<p>{step.note}</p>
							</div>
							{step.action !== undefined && <div className="welcome-step-action">{step.action}</div>}
						</li>
					))}
				</ol>
			</div>
			<div className="welcome-art" aria-hidden="true">
				<BrandMark size={220} />
			</div>
		</section>
	)
}
