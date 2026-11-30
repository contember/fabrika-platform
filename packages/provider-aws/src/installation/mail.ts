// The installation's grant to send mail through Amazon SES with the task role (`@fabrika/email`'s `ses` provider,
// `FABRIKA_EMAIL_SES_CREDENTIALS=task-role`). Control dispatches the relay's mail and IAM falls back to its own sender
// when the relay refuses (ADR-0019 §8), so both tasks' roles hold it, and nothing else does.
//
// - **One identity.** `ses:SendEmail` on the one SES identity the operator names (`--ses-identity`, a domain or an
//   address, recorded with the installation's choices), in any region, because SES's region is the transport's
//   (`FABRIKA_EMAIL_SES_REGION`), not necessarily the installation's. The identity's ARN names this account alone.
// - **Configuration sets.** A message that names a configuration set (`FABRIKA_EMAIL_SES_CONFIGURATION_SET`) is
//   authorized against it too, so the grant reaches this account's configuration sets; a set holds no mail of its own.
// - **Without an identity no grant.** IAM's task role (`runtime.ts`) is there either way and holds nothing then, so
//   removing the identity drops a policy and never a role IAM's task definition still names.
//
// UNVERIFIED: that SES v2's `SendEmail` is authorized as `ses:SendEmail` on the identity and the configuration set
// follows the Service Authorization Reference; it was not checked against an account.

import type { JsonValue } from '@fabrika/provider-contract'

/** The flag and the variable that name the identity, and the value that removes it on an upgrade. */
export const AWS_SES_IDENTITY_FLAG = '--ses-identity'
export const AWS_SES_IDENTITY_VARIABLE = 'FABRIKA_AWS_SES_IDENTITY'
export const AWS_SES_IDENTITY_NONE = 'none'

/** A lower-case domain of at least two labels, or one address at such a domain: what SES verifies as an identity. */
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/
const LOCAL_PART = /^[a-z0-9!#$%&'+=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'+=?^_`{|}~-]+)*$/

/** Whether `value` is an identity the grant names: a domain, or an address, lower-case. */
export function isAwsSesIdentity(value: string): boolean {
	const at = value.lastIndexOf('@')
	if (at < 0) return DOMAIN.test(value)
	const local = value.slice(0, at)
	return local.length <= 64 && LOCAL_PART.test(local) && DOMAIN.test(value.slice(at + 1))
}

/** The statement that lets a role send as `identity`, in this account alone. */
export function awsSesSendStatement(accountId: string, identity: string): JsonValue {
	if (!/^\d{12}$/.test(accountId)) throw new Error('aws: the account id is not twelve digits')
	if (!isAwsSesIdentity(identity)) throw new Error('aws: the SES identity is not a lower-case domain or address')
	return {
		Effect: 'Allow',
		Action: ['ses:SendEmail'],
		Resource: [`arn:aws:ses:*:${accountId}:identity/${identity}`, `arn:aws:ses:*:${accountId}:configuration-set/*`],
	}
}
