// IAM's mailbox normalization is the membership contract's, so the application test kit's stand-in agrees with it.
import { normalizeEmailIdentity } from '@fabrika/auth-core'
import { z } from 'zod'
import { hashToken } from './secret'

export { normalizeEmailIdentity }

/** An address a sign-in form carries, normalized as `principals.email` holds it. */
export const emailFieldSchema = z.string().transform(normalizeEmailIdentity).pipe(z.string().min(1).max(254).includes('@'))

/** The hash an attempt to sign in by mail and its limits name an address by, so none of them holds an address nobody here has. */
export function emailAddressHash(email: string): Promise<string> {
	return hashToken(`email-sign-in:address:${normalizeEmailIdentity(email)}`)
}
