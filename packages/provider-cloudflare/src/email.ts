// The installation's mail transport as a Cloudflare deploy and installer read it: the built-in providers and
// `cloudflare-binding`, which a deploy declares as a `send_email` binding instead of handing the Worker a credential.

import type { EmailProviderRegistry, EmailTransportConfig } from '@fabrika/email'
import { CLOUDFLARE_BINDING_EMAIL_PROVIDER, declaredCloudflareBindingEmailProviders, SEND_EMAIL_BINDING } from '@fabrika/email/cloudflare-binding'
import { builtinEmailProviders } from '@fabrika/email/providers'
import { EmailService } from 'oblaka-iac'

/** The providers `FABRIKA_EMAIL_PROVIDER` may name on a Cloudflare installation, sorted by name. */
export const cloudflareEmailProviders: EmailProviderRegistry = Object.fromEntries(
	Object.entries({ ...builtinEmailProviders, ...declaredCloudflareBindingEmailProviders }).sort(([left], [right]) => left.localeCompare(right)),
)

/**
 * The Worker's `send_email` binding for a `cloudflare-binding` transport, restricted to the installation's sender; none
 * for any other transport, so an installation on a REST provider deploys as before.
 */
export function sendEmailBindings(email: EmailTransportConfig): Record<string, EmailService> {
	if (email.kind !== 'provider' || email.provider !== CLOUDFLARE_BINDING_EMAIL_PROVIDER) return {}
	return { [SEND_EMAIL_BINDING]: new EmailService({ allowedSenderAddresses: [email.from.address] }) }
}
