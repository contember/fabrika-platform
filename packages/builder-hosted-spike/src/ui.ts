import type { AuthContext } from '@fabrika/auth'
import type { BuilderService } from './service'

const escape = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

function page(title: string, content: string, actor: string): Response {
	return new Response(
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
		<title>${escape(title)} · Fabrika builder</title><link rel="stylesheet" href="/style.css"></head><body>
		<header><a class="brand" href="/">fabrika <span>builder</span></a><span class="muted">Local hosted-builder spike</span><span>${
			escape(actor)
		}</span></header>
		<main>${content}</main><script type="module" src="/ui.js"></script></body></html>`,
		{
			headers: {
				'content-type': 'text/html; charset=utf-8',
				'content-security-policy':
					"default-src 'self'; script-src 'self'; style-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
				'cache-control': 'no-store',
			},
		},
	)
}

export function applicationsPage(service: BuilderService, auth: AuthContext): Response {
	const projects = service.list(auth)
	return page(
		'Applications',
		`<div class="page-head"><h1>Your applications</h1><p>Create and change applications in your chat. Review their decisions and working versions here.</p></div>
		<section class="panel"><h2>Connect your MCP client</h2><p>Endpoint: <code>http://builder.fabrika.localhost:18080/mcp</code></p>
		<p class="muted">This local spike uses an IAM-issued service key. The model writes code; Fabrika runs checks and hosts the application.</p></section>
		<section><h2>Applications <span class="count">${projects.length}</span></h2>${
			projects.length === 0
				? '<p>No applications yet. Ask your connected chat to create one.</p>'
				: `<ul class="project-list">${
					projects.map((project) =>
						`<li><a href="/projects/${project.id}"><strong>${escape(project.name)}</strong><span>${escape(project.brief)}</span></a></li>`
					).join('')
				}</ul>`
		}</section>`,
		auth.principal?.label ?? '',
	)
}

export function projectPage(service: BuilderService, auth: AuthContext, projectId: string): Response {
	const state = service.get(auth, projectId)
	const revision = service.store.revision(state.project.currentRevision)
	const previous = revision.parentId ? service.store.revision(revision.parentId) : null
	const canReview = auth.principal?.type === 'user' && auth.can('project.review', { type: 'project', value: projectId })
	const latestReview = state.reviews.findLast((review) => review.revisionId === revision.id)
	const changed = revision.files.filter((file) => previous?.files.find((old) => old.path === file.path)?.content !== file.content)
	return page(
		state.project.name,
		`<a href="/" class="back">← All applications</a>
		<div class="page-head"><h1>${escape(state.project.name)}</h1><p>${escape(state.project.brief)}</p></div>
		<div class="version-bar"><span>Revision <code>${revision.id}</code></span><span>Checks: <strong data-status="${state.job?.status ?? 'not-run'}">${
			state.job?.status ?? 'not run'
		}</strong></span>
		<span>Review: <strong>${
			latestReview ? latestReview.decision === 'approve' ? 'Approved' : 'Changes requested' : 'Awaiting review'
		}</strong></span></div>
		<div class="columns"><div>
		<section class="panel"><h2>What is changing</h2><p>${escape(revision.plan.summary)}</p><h3>Decisions</h3><ul>${
			revision.plan.decisions.map((item) => `<li>${escape(item)}</li>`).join('')
		}</ul>
		<h3>Acceptance</h3><ul>${revision.plan.acceptance.map((item) => `<li>${escape(item)}</li>`).join('')}</ul></section>
		<section class="panel"><h2>Try the application</h2>${
			state.preview
				? `<p><a class="button" href="${state.preview.url}" target="_blank" rel="noopener noreferrer">Open preview</a></p><p class="muted">Preview revision <code>${state.preview.revisionId}</code></p>`
				: '<p>No preview yet. Ask your chat to run checks and start it.</p>'
		}
		${
			state.preview && state.preview.revisionId !== revision.id
				? '<p>This preview is an earlier revision. Ask your chat to start the current revision before trying this change.</p>'
				: ''
		}
		${
			state.staging
				? `<p><a class="button" href="${state.staging.url}" target="_blank" rel="noopener noreferrer">Open staging</a></p><p class="muted">Staging revision <code>${state.staging.revisionId}</code></p>`
				: '<p class="muted">Staging has not been published.</p>'
		}</section>
		<section class="panel"><h2>Review this revision</h2>${
			canReview
				? `<form id="review-form" data-project="${projectId}" data-revision="${revision.id}">
		<label for="review-note">Feedback and decisions</label><textarea id="review-note" name="note" rows="5" maxlength="4000" placeholder="What should change? What have you tried?"></textarea>
		<div class="actions"><button type="submit" name="decision" value="approve" class="primary">Approve this revision</button><button type="submit" name="decision" value="changes_requested">Request changes</button></div>
		<p id="review-status" role="status"></p></form>`
				: '<p>You need human project.review permission to submit a review.</p>'
		}
		<p class="muted">Review is saved against this revision. Your chat reads it through get_project. New changes need a new review.</p></section>
		<section class="panel"><h2>Review history</h2>${
			state.reviews.length === 0
				? '<p class="muted">No feedback yet.</p>'
				: state.reviews.toReversed().map((review) =>
					`<article class="review"><strong>${review.decision === 'approve' ? 'Approved' : 'Changes requested'}</strong>
		<span class="muted"> · ${escape(review.reviewerLabel)} · ${escape(review.createdAt)}</span><p>${
						escape(review.note)
					}</p><code>${review.revisionId}</code></article>`
				).join('')
		}</section>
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
		<p class="muted">Checks run the project tests and build in a separate container. Test code is part of the revision being reviewed.</p></section>
		</div></div>`,
		auth.principal?.label ?? '',
	)
}
