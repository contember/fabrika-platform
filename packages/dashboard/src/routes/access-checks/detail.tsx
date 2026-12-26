import { createPage, Link } from '@buzola/router'
import { approvalView, CONTROL_ACTIONS } from '@fabrika/control-contract'
import { Icon } from '../../components/Icon'
import { reloadable } from '../../components/Reloadable'
import { Chip, type Lamp, Status } from '../../components/Status'
import { Words } from '../../components/Words'
import { api, type PullRequestAccessDto, type PullRequestAccessResultDto } from '../../lib/api'
import { holdsAtApp } from '../../lib/console-access'
import { fmtDate, shortSha } from '../../lib/format'
import { consoleSession } from '../../lib/session'
import { ChangeBody, ChangeSummary } from '../approvals/detail'

// The page a pull request's access check links to from GitHub: what the head would change in an environment's access,
// as the approval page shows a run's change. Information only: the deploy of the merge is classified and approved on its own.

export default createPage()
	.params({ id: 'string', env: 'string', sha: 'string' })
	.loader(async ({ params }) => {
		const [check, { access }] = await Promise.all([
			api.apps.environments.pullRequestAccess.get({ appId: params.id, env: params.env, headSha: params.sha }),
			consoleSession(),
		])
		// A deploy reader may manage no application: then the way back is the deploy runs, not the Access tab.
		return { check, managesApp: access === null || holdsAtApp(access, CONTROL_ACTIONS.APP_MANAGE, params.id) }
	})
	.route('/access-checks/:id/:env/:sha')
	.render(reloadable(({ data }) => <AccessCheckView check={data.check} managesApp={data.managesApp} />))

export function AccessCheckView({ check, managesApp }: { check: PullRequestAccessDto; managesApp: boolean }) {
	const { result } = check
	const state = checkState(result)
	return (
		<>
			<div className="page-head">
				{managesApp
					? (
						<Link to="apps/access" params={{ id: check.appId, env: check.env }} className="back-link">
							<Icon name="chevron-left" size={14} />
							Access of {check.appId}
						</Link>
					)
					: (
						<Link to="runs" className="back-link">
							<Icon name="chevron-left" size={14} />
							Deploy runs
						</Link>
					)}
				<div className="page-head-row">
					<div>
						<h1>Access check of pull request #{check.pullNumber}</h1>
						<div className="subtitle">
							<Chip>{check.env}</Chip>
							<span className="dot-sep" />
							commit <code>{shortSha(check.headSha)}</code>
							<span className="dot-sep" />
							{check.appId}
						</div>
					</div>
					<div className="row-actions">
						<Status lamp={state.lamp}>{state.text}</Status>
					</div>
				</div>
			</div>

			<section>
				<div className="detail-grid">
					<div>
						<h4>Commit</h4>
						<code>{shortSha(check.headSha)}</code>
					</div>
					<div>
						<h4>Compared with</h4>
						{result?.kind !== 'classified'
							? <span className="muted">the access {check.env} published</span>
							: result.baselineRunId === null
							? <span className="muted">nothing published yet</span>
							: (
								<Link to="runs/detail" params={{ id: result.baselineRunId }}>
									run <code>{result.baselineRunId.slice(0, 8)}</code>
								</Link>
							)}
					</div>
					<div>
						<h4>Checked</h4>
						{fmtDate(check.checkedAt)}
					</div>
				</div>
			</section>

			{result === null && (
				<p className="notice" role="status">
					This check was posted before Control kept its result. Re-run it on the pull request to see its lines here.
				</p>
			)}
			{result?.kind === 'refused' && (
				<div className="notice notice-bad" role="status">
					<p>The deploy would refuse this commit, so it changes no access until that is fixed.</p>
					<p>
						<Words text={result.reason} />
					</p>
				</div>
			)}
			{result?.kind === 'classified' && <ClassifiedChange env={check.env} result={result} />}
		</>
	)
}

function ClassifiedChange({ env, result }: { env: string; result: Extract<PullRequestAccessResultDto, { kind: 'classified' }> }) {
	const view = approvalView(result.changes)
	if (result.changes.length === 0) {
		return (
			<p className="notice" role="status">
				This commit changes no access on {env}. {comparedWith(env, result)}
			</p>
		)
	}
	return (
		<>
			<ChangeSummary view={view} outcome={`${outcomeSentence(env, result)} ${comparedWith(env, result)}`} />
			{/* The check keeps the classification, not the head's surface, so no row says what stands in front of an endpoint. */}
			<ChangeBody view={view} changes={result.changes} endpoints={null} crossOrigins={undefined} />
		</>
	)
}

function checkState(result: PullRequestAccessResultDto | null): { lamp: Lamp; text: string } {
	if (result === null) return { lamp: 'idle', text: 'Result not kept' }
	if (result.kind === 'refused') return { lamp: 'stop', text: 'The deploy would refuse it' }
	if (result.outcome !== 'widening') return { lamp: 'ok', text: result.outcome === 'none' ? 'No access change' : 'Narrows access' }
	return { lamp: 'run', text: result.waits ? 'Widens access: needs approval at deploy' : 'Widens access' }
}

/** What a deploy of this change would do on the environment; the check itself decides nothing. */
function outcomeSentence(env: string, result: Extract<PullRequestAccessResultDto, { kind: 'classified' }>): string {
	if (result.outcome !== 'widening') return 'It only narrows access or leaves it unchanged.'
	if (result.waits) return `It widens access, and a line needs approval on ${env}, so its deploy will wait for a person.`
	if (!result.protected) return `It widens access; ${env} is not protected, so its deploy publishes it without waiting.`
	return `It widens access, and nothing in it needs approval on ${env}, so its deploy publishes it without waiting.`
}

function comparedWith(env: string, result: Extract<PullRequestAccessResultDto, { kind: 'classified' }>): string {
	return result.deployedByMerge
		? `The merge deploys ${env}; this compares the pull request's head with what ${env} runs now, and the merge commit is checked again at deploy.`
		: `The merge does not deploy ${env}; this compares the pull request's head with what ${env} runs now.`
}
