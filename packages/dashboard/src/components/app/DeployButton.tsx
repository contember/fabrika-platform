import { useNavigate } from '@buzola/router'
import { CONTROL_ACTIONS } from '@fabrika/control-contract'
import { useRef, useState } from 'react'
import { api, type AppDto, type AppEnvDto } from '../../lib/api'
import { mayDo } from '../../lib/console-access'
import { useConsoleAccess } from '../../lib/console-caller'
import { shortRef, shortSha } from '../../lib/format'
import { ConfirmDialog } from '../ConfirmDialog'
import { Icon } from '../Icon'

/**
 * What a manual deploy of the environment builds, as Control resolves it (`triggerDeployUseCase`): the environment's
 * trigger ref when it names one ref, else the application's default branch. A pattern (`refs/tags/v*`) names no one
 * ref, so it falls through to the default branch there too.
 */
export function manualDeployRef(app: Pick<AppDto, 'defaultBranch'>, env: Pick<AppEnvDto, 'triggerRef'>): { kind: 'branch' | 'tag'; name: string } {
	const ref = env.triggerRef !== null && !env.triggerRef.includes('*') ? env.triggerRef : `refs/heads/${app.defaultBranch}`
	return { kind: ref.startsWith('refs/tags/') ? 'tag' : 'branch', name: shortRef(ref) }
}

/**
 * Deploy one environment and follow the run; offered to a holder of `deploy.trigger` there. Never the page's filled
 * button. It asks first, naming what it builds, where, what it replaces, and whether the environment holds a widening
 * change for a person: a deploy from a run's page ("Deploy again") confirms the same way. `named` puts the environment in
 * the visible text, where the button does not stand in that environment's row. `running` is the commit the environment
 * publishes now, when the page read it.
 */
export function DeployButton({ app, env, running = null, named = false }: {
	app: Pick<AppDto, 'id' | 'defaultBranch'>
	env: DeployedEnvironment & Pick<AppEnvDto, 'kind'>
	running?: string | null
	named?: boolean
}) {
	const access = useConsoleAccess()
	const navigate = useNavigate()
	const [confirming, setConfirming] = useState(false)
	const button = useRef<HTMLButtonElement>(null)

	// Only binding a workspace starts a dev environment's run; Control refuses a deploy there (as "Deploy again" hides).
	if (env.kind === 'dev') return null
	if (!mayDo(access, CONTROL_ACTIONS.DEPLOY_TRIGGER, { app: app.id, env: env.env })) return null

	async function deploy() {
		const run = await api.deploy({ appId: app.id, env: env.env })
		navigate('runs/detail', { params: { id: run.id } })
	}

	function close() {
		setConfirming(false)
		requestAnimationFrame(() => button.current?.focus())
	}

	return (
		<>
			<button
				ref={button}
				type="button"
				className="small"
				onClick={() => setConfirming(true)}
				aria-haspopup="dialog"
				aria-label={named ? undefined : `Deploy ${env.env}`}
			>
				<Icon name="bolt" size={12} />
				{named ? `Deploy ${env.env}` : 'Deploy'}
			</button>
			{confirming && <DeployDialog app={app} env={env} running={running} onConfirm={deploy} onClose={close} />}
		</>
	)
}

/** What the dialog reads of the environment: its ref, its protection, and whether anything is published there. */
type DeployedEnvironment = Pick<AppEnvDto, 'env' | 'triggerRef' | 'protected' | 'publishedRunId'>

/**
 * Names the ref, the environment and what runs there now; a refusal shows in the dialog. `running` is the published
 * run's commit when the page read it: null with a published run means it could not be read, not that nothing runs.
 */
export function DeployDialog({ app, env, running, onConfirm, onClose }: {
	app: Pick<AppDto, 'id' | 'defaultBranch'>
	env: DeployedEnvironment
	running: string | null
	onConfirm: () => Promise<void>
	onClose: () => void
}) {
	const ref = manualDeployRef(app, env)
	return (
		<ConfirmDialog
			title={`Deploy ${app.id} to ${env.env}`}
			confirmLabel={`Deploy to ${env.env}`}
			body={
				<>
					<p>
						Builds {ref.kind === 'tag' ? 'the tag' : 'the newest commit of'} <code>{ref.name}</code> and deploys it to <strong>{env.env}</strong>,{' '}
						{env.publishedRunId === null ? 'where nothing is published yet.' : running === null ? 'replacing what runs there now.' : (
							<>
								replacing <code>{shortSha(running)}</code>, which runs there now.
							</>
						)}
					</p>
					{env.protected && (
						<p className="muted">
							{env.env}{' '}
							is protected: if the change is of a kind it approves, such as one that widens access, the deploy waits on Approvals until a person decides.
						</p>
					)}
				</>
			}
			onConfirm={onConfirm}
			onClose={onClose}
		/>
	)
}
