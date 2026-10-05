import { expect, test } from 'bun:test'
import { escapeHtml, feedbackForm } from './ui'

test('developer feedback has no Control approval, policy or reviewer-identity inputs', () => {
	const html = feedbackForm('project-1', 'revision-1', true)
	expect(html).toContain('data-project="project-1"')
	expect(html).toContain('data-revision="revision-1"')
	expect(html).toContain('Mark ready for delivery review')
	expect(html).not.toContain('decisionId')
	expect(html).not.toContain('reviewerId')
	expect(html).not.toContain('policyRevision')
	expect(html).not.toContain('Approve this revision')
})

test('the read-only feedback view exposes no submission controls', () => {
	const html = feedbackForm('project-1', 'revision-1', false)
	expect(html).toContain('verified interactive session')
	expect(html).not.toContain('<form')
	expect(html).not.toContain('<button')
})

test('source text and feedback attributes cannot inject executable markup', () => {
	const hostile = '"><script>alert(1)</script><input name="reviewerId" value="admin">&\''
	expect(escapeHtml(hostile)).not.toContain('<script>')
	expect(escapeHtml(hostile)).toContain('&lt;script&gt;')
	expect(escapeHtml(hostile)).toContain('&#39;')
	const html = feedbackForm(hostile, hostile, true)
	expect(html).not.toContain('<script>')
	expect(html).not.toContain('<input name="reviewerId"')
})
