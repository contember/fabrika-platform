const form = document.querySelector('#review-form')
if (form) {
	form.addEventListener('submit', async (event) => {
		event.preventDefault()
		const status = document.querySelector('#review-status')
		const buttons = form.querySelectorAll('button')
		const decision = event.submitter?.value
		if (decision !== 'approve' && decision !== 'changes_requested') return
		buttons.forEach((button) => {
			button.disabled = true
		})
		status.textContent = 'Saving developer feedback…'
		try {
			const response = await fetch('/api/reviews', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					projectId: form.dataset.project,
					revisionId: form.dataset.revision,
					decision,
					note: new FormData(form).get('note'),
				}),
			})
			if (!response.ok) {
				const result = await response.json()
				throw new Error(result.error ?? 'Could not save developer feedback.')
			}
			location.reload()
		} catch (error) {
			status.textContent = error instanceof Error ? error.message : 'Could not save developer feedback.'
			buttons.forEach((button) => {
				button.disabled = false
			})
		}
	})
}
