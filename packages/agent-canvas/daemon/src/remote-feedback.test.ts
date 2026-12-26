/**
 * Tests for the remote feedback poller. Uses a real SessionManager with
 * a real share recorded on a session, and mocks `fetch` to simulate
 * worker responses. Verifies persistence, broadcast, dedup, and backoff.
 */

import { SessionManager } from '@fabrika/canvas-kernel/server'
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { startRemoteFeedbackPoller } from './remote-feedback'
import { stubFetch } from './stubFetch'

let testDir: string
beforeEach(() => {
	testDir = mkdtempSync(join(tmpdir(), 'canvas-rf-test-'))
})
afterEach(() => {
	try {
		rmSync(testDir, { recursive: true, force: true })
	} catch {}
})

function newSessionManager(): SessionManager {
	return new SessionManager(testDir)
}

const originalFetch = globalThis.fetch
const originalEndpoint = process.env.CANVAS_SHARE_ENDPOINT

beforeEach(() => {
	process.env.CANVAS_SHARE_ENDPOINT = 'https://mock.example.com'
})

afterEach(() => {
	globalThis.fetch = originalFetch
	if (originalEndpoint !== undefined) process.env.CANVAS_SHARE_ENDPOINT = originalEndpoint
	else delete process.env.CANVAS_SHARE_ENDPOINT
})

function setupSession(sm: SessionManager): { sessionId: string; shareId: string } {
	const sessionId = `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
	const shareId = 'abc123def456'
	sm.upsert(sessionId, new Map([['plan.jsx', 'x']]), '/tmp')
	sm.saveCompiled(sessionId, 'plan.jsx', 'x')
	sm.addShare(sessionId, {
		shareId,
		url: 'https://mock.example.com/s/' + shareId,
		revision: 1,
		createdAt: new Date().toISOString(),
	})
	return { sessionId, shareId }
}

describe('startRemoteFeedbackPoller', () => {
	test('persists fetched entries and updates lastFeedbackAt', async () => {
		const sm = newSessionManager()
		const { sessionId, shareId } = setupSession(sm)

		let calls = 0
		stubFetch((url) => {
			calls++
			expect(url).toContain(`/shares/${shareId}/feedback`)
			return new Response(
				JSON.stringify({
					entries: [{
						id: 'fb1',
						shareId,
						revision: 1,
						submittedAt: '2026-04-09T10:00:00.000Z',
						author: { id: 'u1', name: 'Alice' },
						annotations: [{
							id: 'a1',
							snippet: 'x',
							note: 'good',
							createdAt: '2026-04-09T10:00:00.000Z',
						}],
					}],
					latestAt: '2026-04-09T10:00:00.000Z',
				}),
				{ status: 200 },
			)
		})

		const broadcasted: { sessionId: string; revision: number; count: number }[] = []
		const broadcast = (sid: string, rev: number, entries: unknown[]) => {
			broadcasted.push({ sessionId: sid, revision: rev, count: entries.length })
		}

		const poller = startRemoteFeedbackPoller(sm, broadcast, '0.0.0')
		// Wait for at least one poll cycle
		await new Promise((r) => setTimeout(r, 100))
		poller.stop()

		expect(calls).toBeGreaterThanOrEqual(1)
		expect(broadcasted.length).toBeGreaterThanOrEqual(1)
		expect(broadcasted[0].sessionId).toBe(sessionId)
		expect(broadcasted[0].revision).toBe(1)
		expect(broadcasted[0].count).toBe(1)

		const persisted = sm.getRemoteFeedback(sessionId, 1)
		expect(persisted).toHaveLength(1)
		expect(persisted[0].id).toBe('fb1')
		expect(persisted[0].author.name).toBe('Alice')

		const updatedShare = sm.getShares(sessionId).find((s) => s.shareId === shareId)
		expect(updatedShare?.lastFeedbackAt).toBe('2026-04-09T10:00:00.000Z')

		sm.remove(sessionId)
	})

	test('dedupes entries by id across polls', async () => {
		const sm = newSessionManager()
		const { sessionId } = setupSession(sm)

		const sameEntry = {
			id: 'fb-same',
			shareId: 'abc123def456',
			revision: 1,
			submittedAt: '2026-04-09T10:00:00.000Z',
			author: { id: 'u1', name: 'Bob' },
			annotations: [],
		}
		stubFetch(() => new Response(JSON.stringify({ entries: [sameEntry] }), { status: 200 }))

		const poller = startRemoteFeedbackPoller(sm, () => {}, '0.0.0')
		await new Promise((r) => setTimeout(r, 200))
		poller.stop()

		// Even after multiple polls returning the same entry, only one should be persisted.
		const persisted = sm.getRemoteFeedback(sessionId, 1)
		expect(persisted).toHaveLength(1)

		sm.remove(sessionId)
	})

	test('stores an entry the worker lists after a newer one, and announces each entry once', async () => {
		const sm = newSessionManager()
		const { sessionId, shareId } = setupSession(sm)
		const entry = (id: string, age: number) => ({
			id,
			shareId,
			revision: 1,
			submittedAt: new Date(Date.now() - age).toISOString(),
			author: { id: 'u1', name: 'Eve' },
			annotations: [],
		})
		const late = entry('fb-late', 30_000)
		const listed = [entry('fb-old', 600_000), entry('fb-first', 1_000)]
		// Answers as the worker does: the entries after `since`, and the time of the newest one.
		stubFetch((url) => {
			const since = new URL(url).searchParams.get('since') ?? ''
			const entries = listed.filter((e) => e.submittedAt > since)
			return Response.json({ entries, latestAt: entries.reduce((acc, e) => (e.submittedAt > acc ? e.submittedAt : acc), since) })
		})
		const announced: string[][] = []
		const poll = async () => {
			const poller = startRemoteFeedbackPoller(sm, (_session, _revision, entries) => announced.push(entries.map((e) => e.id)), '0.0.0')
			await new Promise((r) => setTimeout(r, 100))
			poller.stop()
		}

		await poll()
		listed.push(late)
		await poll()
		await poll()

		expect(announced).toEqual([['fb-old', 'fb-first'], ['fb-late']])
		expect(sm.getRemoteFeedback(sessionId, 1).map((e) => e.id)).toEqual(['fb-old', 'fb-first', 'fb-late'])
		// The cursor is past the old entry, and not past those another one may still precede.
		expect(sm.getShares(sessionId)[0]?.lastFeedbackAt).toBe(listed[0]?.submittedAt)

		// Minutes later it passes them too, and nothing is announced again.
		setSystemTime(Date.now() + 6 * 60_000)
		await poll()
		setSystemTime()
		expect(announced).toHaveLength(2)
		expect(sm.getShares(sessionId)[0]?.lastFeedbackAt).toBe(listed[1]?.submittedAt)

		sm.remove(sessionId)
	})

	test('moves past entries it cannot use, and keeps an entry whose responses do not fit', async () => {
		const sm = newSessionManager()
		const { sessionId, shareId } = setupSession(sm)

		const since: string[] = []
		stubFetch((url) => {
			since.push(new URL(url).searchParams.get('since') ?? '')
			return Response.json({
				entries: [
					{ id: 'junk', revision: 'one' },
					{
						id: 'fb-newer',
						shareId,
						revision: 1,
						submittedAt: '2026-04-09T11:00:00.000Z',
						author: { id: 'u1', name: 'Carol' },
						annotations: [],
						generalNote: 'see answers',
						responses: [{ id: 'when', type: 'date', label: 'When?', value: '2026-05-01' }],
					},
				],
				latestAt: '2026-04-09T11:00:00.000Z',
			})
		})

		const poller = startRemoteFeedbackPoller(sm, () => {}, '0.0.0')
		await new Promise((r) => setTimeout(r, 100))
		poller.stop()

		expect(since[0]).toBe('')
		expect(sm.getShares(sessionId).find((s) => s.shareId === shareId)?.lastFeedbackAt).toBe('2026-04-09T11:00:00.000Z')
		const [persisted] = sm.getRemoteFeedback(sessionId, 1)
		expect(persisted?.generalNote).toBe('see answers')

		sm.remove(sessionId)
	})

	test('moves past an entry that does not decrypt, but not past entries it failed to store', async () => {
		const sm = newSessionManager()
		const { sessionId, shareId } = setupSession(sm)
		const encrypted = {
			id: 'fb-locked',
			shareId,
			revision: 1,
			submittedAt: '2026-04-09T12:00:00.000Z',
			author: { id: 'u1', name: 'Y2lwaGVy' },
			annotations: [],
			encryption: { alg: 'AES-GCM', v: 1 },
		}
		const plain = { id: 'fb-plain', shareId, revision: 1, submittedAt: '2026-04-09T12:00:00.000Z', author: { id: 'u1', name: 'Dan' }, annotations: [] }
		let entries: unknown[] = [encrypted]
		stubFetch(() => Response.json({ entries, latestAt: '2026-04-09T12:00:00.000Z' }))

		// The share has no local key, so the entry never decrypts: the cursor still moves.
		let poller = startRemoteFeedbackPoller(sm, () => {}, '0.0.0')
		await new Promise((r) => setTimeout(r, 100))
		poller.stop()
		expect(sm.getShares(sessionId).find((s) => s.shareId === shareId)?.lastFeedbackAt).toBe('2026-04-09T12:00:00.000Z')

		// Storing fails: the cursor stays, so the entry is fetched again.
		sm.updateShareLastFeedback(sessionId, shareId, '2026-04-09T11:59:00.000Z')
		entries = [plain]
		sm.appendRemoteFeedback = () => {
			throw new Error('disk full')
		}
		poller = startRemoteFeedbackPoller(sm, () => {}, '0.0.0')
		await new Promise((r) => setTimeout(r, 100))
		poller.stop()
		expect(sm.getShares(sessionId).find((s) => s.shareId === shareId)?.lastFeedbackAt).toBe('2026-04-09T11:59:00.000Z')

		sm.remove(sessionId)
	})

	test('404 stops further polls (revoked share)', async () => {
		const sm = newSessionManager()
		const { sessionId, shareId } = setupSession(sm)

		let calls = 0
		stubFetch(() => {
			calls++
			return new Response('not found', { status: 404 })
		})

		const poller = startRemoteFeedbackPoller(sm, () => {}, '0.0.0')
		await new Promise((r) => setTimeout(r, 200))
		poller.stop()

		// After the first 404 the share is marked dead — calls should stay at 1.
		expect(calls).toBe(1)
		void shareId
		sm.remove(sessionId)
	})

	test('does nothing when no shares exist', async () => {
		const sm = newSessionManager()
		let calls = 0
		stubFetch(() => {
			calls++
			return new Response('', { status: 200 })
		})

		const poller = startRemoteFeedbackPoller(sm, () => {}, '0.0.0')
		await new Promise((r) => setTimeout(r, 100))
		poller.stop()

		expect(calls).toBe(0)
	})
})
