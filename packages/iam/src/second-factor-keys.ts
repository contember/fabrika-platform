// The rotation of `FABRIKA_IAM_DATA_KEY` (`src/data-key.ts`): with the new key listed first and the old one after it,
// each sealed TOTP secret is re-wrapped under the new key the next time it is opened, and the daily maintenance pass
// re-wraps the rest. The pass logs how many are left, so the operator knows when the old key can be dropped.

import type { DataKeyring, SealedValue } from './data-key'
import { logWarn } from './log'
import { sealedValueOf, type SecondFactorRow } from './repositories/second-factors'
import type { Services } from './services'

/** Rows read per page; the pass pages through all of them, past the ones no key opens. */
const REWRAP_PAGE = 500

/**
 * Open a principal's sealed secret, and re-wrap it under the first key when another one wraps it. A failed re-wrap is
 * logged and leaves the row for the maintenance pass; the opened secret is answered either way. Throws as
 * `DataKeyring.open` when no configured key opens it.
 */
export async function openSecondFactor(keyring: DataKeyring, services: Services, row: SecondFactorRow): Promise<Uint8Array<ArrayBuffer>> {
	const sealed = sealedValueOf(row)
	const opened = await keyring.open(row.principal_id, sealed)
	if (opened.stale) {
		try {
			const rewrapped = await keyring.rewrap(row.principal_id, sealed)
			if (rewrapped !== null) await services.repositories.secondFactors.rewrap(row.principal_id, sealed, rewrapped)
		} catch (err) {
			logWarn('an authenticator could not be re-wrapped under the first FABRIKA_IAM_DATA_KEY', err)
		}
	}
	return opened.value
}

export interface RewrapOutcome {
	readonly rewrapped: number
	/** Rows no configured key opens; they stay as they are. */
	readonly unreadable: number
	/** Rows still not wrapped by the first key after the pass, the unreadable ones included. */
	readonly remaining: number
}

/**
 * The maintenance pass: re-wrap every secret the first key does not wrap, a page at a time, then log what is left. Silent when there is
 * nothing to do and one key is configured; with more than one it says when the others may be dropped.
 */
export async function rewrapSecondFactors(services: Services, pageSize: number = REWRAP_PAGE): Promise<RewrapOutcome | null> {
	const keyring = services.dataKey
	if (keyring === null) return null
	const repository = services.repositories.secondFactors
	const activeId = await keyring.activeId()
	let rewrapped = 0
	let unreadable = 0
	let afterPrincipalId = ''
	for (;;) {
		const page = await repository.sealedUnderOtherKeys(activeId, afterPrincipalId, pageSize)
		for (const row of page) {
			const sealed = sealedValueOf(row)
			let after: SealedValue | null
			try {
				after = await keyring.rewrap(row.principal_id, sealed)
			} catch {
				unreadable++
				continue
			}
			if (after !== null && await repository.rewrap(row.principal_id, sealed, after)) rewrapped++
		}
		const last = page.at(-1)
		if (page.length < pageSize || last === undefined) break
		afterPrincipalId = last.principal_id
	}
	const remaining = await repository.countUnderOtherKeys(activeId)
	if (remaining > 0 || keyring.size > 1) {
		const done = remaining === 0 ? '; every one is wrapped by the first key, so the other keys can be removed' : ''
		const lost = unreadable === 0 ? '' : `, ${unreadable} of them opened by no configured key`
		console.info(
			`FABRIKA_IAM_DATA_KEY (${keyring.size} keys): ${rewrapped} authenticators re-wrapped, ${remaining} not wrapped by the first key${lost}${done}`,
		)
	}
	return { rewrapped, unreadable, remaining }
}
