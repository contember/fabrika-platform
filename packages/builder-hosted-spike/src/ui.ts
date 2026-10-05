import type { AuthContext } from '@fabrika/auth'
import type { Review } from './model'
import type { BuilderService } from './service'

export const escapeHtml = (value: string): string =>
	value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')

const escape = escapeHtml

export function feedbackForm(projectId: string, revisionId: string, canReview: boolean): string {
	if (!canReview) return '<p>You need a verified interactive session and project.review permission to submit developer feedback.</p>'
	return `<form id="review-form" data-project="${escape(projectId)}" data-revision="${escape(revisionId)}">
		<label for="review-note">Feedback and observations</label><textarea id="review-note" name="note" rows="5" maxlength="4000" placeholder="What should change? What have you tried?"></textarea>
		<div class="actions"><button type="submit" name="decision" value="approve" class="primary">Mark ready for delivery review</button><button type="submit" name="decision" value="changes_requested">Request changes</button></div>
		<p id="review-status" role="status"></p></form>`
}

function page(title: string, content: string, actor: string): Response {
	return new Response(
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
		<title>${escape(title)} · Fabrika builder</title><link rel="stylesheet" href="/style.css"></head><body>
		<header><a class="brand" href="/">fabrika <span>builder</span></a><span class="muted">Hosted application workspace</span><span>${
			escape(actor)
		}</span></header>
		<main>${content}</main><script type="module" src="/ui.js"></script></body></html>`,
		{
			headers: {
				'content-type': 'text/html; charset=utf-8',
				'content-security-policy':
					"default-src 'self'; script-src 'self'; style-src 'self'; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
				'cache-control': 'no-store',
				'referrer-policy': 'no-referrer',
				'x-content-type-options': 'nosniff',
			},
		},
	)
}

export async function applicationsPage(
	service: BuilderService,
	auth: AuthContext,
	options: { after?: string; limit?: number } = {},
): Promise<Response> {
	const { projects, next } = await service.list(auth, options)
	return page(
		'Applications',
		`<div class="page-head"><h1>Your applications</h1><p>Create and change applications in your chat. Review their decisions and working versions here.</p></div>
		<section class="panel"><h2>Connect your MCP client</h2><p>Endpoint: <code>${escape(`${service.builderOrigin}/mcp`)}</code></p>
		<p class="muted">Use a managed OAuth client and approve the concrete configured binding in IAM. The client writes code; Fabrika runs no language model.</p></section>
		<section><h2>Applications <span class="count">${projects.length}</span></h2>${
			projects.length === 0
				? '<p>No applications yet. Ask your connected chat to create one.</p>'
				: `<ul class="project-list">${
					projects.map((project) =>
						`<li><a href="/projects/${project.id}"><strong>${escape(project.name)}</strong><span>${escape(project.brief)}</span></a></li>`
					).join('')
				}</ul>`
		}${next ? `<p><a href="/?after=${escape(next)}">Next applications</a></p>` : ''}</section>`,
		auth.principal?.label ?? '',
	)
}

function reviewEntry(review: Review): string {
	return `<article class="review"><strong>${review.decision === 'approve' ? 'Ready for delivery review' : 'Changes requested'}</strong>
		<span class="muted"> · ${escape(review.reviewerLabel)} · ${escape(review.createdAt)}</span><p>${escape(review.note)}</p><code>${
		escape(review.revisionId)
	}</code></article>`
}

function selectedRuntimeLink(label: string, selected: { url: string; revisionId: string } | null, currentRevision: string): string {
	if (!selected) return `<p>${escape(label)} has no selected healthy revision.</p>`
	return `<p><a href="${escape(selected.url)}" target="_blank" rel="noopener noreferrer">Open ${escape(label.toLowerCase())}</a>
	<span class="muted"> · <code>${escape(selected.revisionId)}</code></span></p>${
		selected.revisionId !== currentRevision ? `<p class="muted">This ${escape(label.toLowerCase())} is an earlier revision.</p>` : ''
	}`
}

export async function projectPage(
	service: BuilderService,
	auth: AuthContext,
	projectId: string,
	feedback: { after?: string; limit?: number } = {},
): Promise<Response> {
	const state = await service.get(auth, projectId)
	const limit = feedback.limit ?? 50
	const { reviews, next } = await service.reviews(auth, projectId, { after: feedback.after, limit })
	const nextQuery = next ? new URLSearchParams({ feedbackAfter: next, feedbackLimit: String(limit) }) : null
	const revision = await service.store.revision(state.project.currentRevision)
	const previous = revision.parentId ? await service.store.revision(revision.parentId) : null
	const canReview = auth.principal?.type === 'user' && auth.authentication?.kind === 'session'
		&& auth.can('project.review', { type: 'project', value: projectId })
	const latestReview = state.latestReview
	const changed = revision.files.filter((file) => previous?.files.find((old) => old.path === file.path)?.content !== file.content)
	return page(
		state.project.name,
		`<a href="/" class="back">← All applications</a>
		<div class="page-head"><h1>${escape(state.project.name)}</h1><p>${escape(state.project.brief)}</p></div>
		<div class="version-bar"><span>Revision <code>${revision.id}</code></span><span>Checks: <strong data-status="${state.job?.status ?? 'not-run'}">${
			state.job?.status ?? 'not run'
		}</strong></span>
		<span>Developer feedback: <strong>${
			latestReview ? latestReview.decision === 'approve' ? 'Ready for delivery review' : 'Changes requested' : 'No feedback yet'
		}</strong></span></div>
		<div class="columns"><div>
		<section class="panel"><h2>What is changing</h2><p>${escape(revision.plan.summary)}</p><h3>Decisions</h3><ul>${
			revision.plan.decisions.map((item) => `<li>${escape(item)}</li>`).join('')
		}</ul>
		<h3>Acceptance</h3><ul>${revision.plan.acceptance.map((item) => `<li>${escape(item)}</li>`).join('')}</ul></section>
		<section class="panel"><h2>Try the application</h2>${selectedRuntimeLink('Preview', state.preview, revision.id)}${
			selectedRuntimeLink('Staging', state.staging, revision.id)
		}<p class="muted">Delivery requires a separate live Control decision. Developer feedback does not approve deployment.</p></section>
		${
			revision.definition
				? `<section class="panel"><h2>Data model and action policy</h2><p>Definition for this revision. Operator ceilings remain independently enforced.</p><details><summary>View definition</summary><pre>${
					escape(JSON.stringify(revision.definition, null, 2))
				}</pre></details></section>`
				: ''
		}
		<section class="panel"><h2>Developer feedback</h2>${feedbackForm(projectId, revision.id, canReview)}
		${
			latestReview && !reviews.some((review) => review.id === latestReview.id)
				? `<h3>Latest feedback for this revision</h3>${reviewEntry(latestReview)}`
				: ''
		}
		<p class="muted">Feedback is saved against this revision and read through get_project. It does not authorize source publication, merge or deployment. Required delivery approvals belong to an exact Control decision and its policy.</p></section>
		<section class="panel"><h2>Feedback history</h2>${
			reviews.length === 0
				? '<p class="muted">No feedback yet.</p>'
				: [...reviews].reverse().map(reviewEntry).join('')
		}${nextQuery ? `<p><a href="${escape(`/projects/${projectId}?${nextQuery}`)}">Next feedback page</a></p>` : ''}</section>
		</div><div>
		<section class="panel"><h2>Changed source <span class="count">${changed.length}</span></h2><p class="muted">Source is shown as text. It never executes on this review origin.</p>${
			changed.map((file) =>
				`<details><summary>${escape(file.path)}</summary>
		${previous ? `<h3>Before</h3><pre>${escape(previous.files.find((old) => old.path === file.path)?.content ?? '')}</pre><h3>After</h3>` : ''}<pre>${
					escape(file.content)
				}</pre></details>`
			).join('')
		}</section>
		<section class="panel"><h2>Check output</h2>${
			state.job
				? `<p>${escape(state.job.status)} · <code>${state.job.id}</code></p><pre>${
					escape(state.job.log || 'Checks are running. Reload for the result.')
				}</pre>`
				: '<p>No checks have run for this revision.</p>'
		}
		<p class="muted">Checks run the project tests and build through the configured execution provider. Test code is part of the revision being reviewed.</p></section>
		</div></div>`,
		auth.principal?.label ?? '',
	)
}
