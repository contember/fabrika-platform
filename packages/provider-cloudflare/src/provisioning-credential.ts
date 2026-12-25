// The provisioning credential of an environment on Postgres recognised by its value, whatever name carries it. No
// imports: the runner's job check (`runner-protocol.ts`) and the deploy's (`database.ts`) both read it.

/** A password this long is a generated credential; a shorter one could appear by chance inside an ordinary value. */
const CREDENTIAL_SUBSTRING_LENGTH = 16

/** A URL's password as it is written in the URL and percent-decoded; none when the URL does not parse. */
const passwordForms = (url: string): readonly string[] => {
	let raw = ''
	try {
		raw = new URL(url).password
	} catch {
		return []
	}
	if (raw === '') return []
	let decoded = raw
	try {
		decoded = decodeURIComponent(raw)
	} catch {
		decoded = raw
	}
	return [...new Set([raw, decoded])]
}

/** Whether `value` carries the provisioning URL, or its password raw or percent-decoded. */
export const holdsProvisioningCredential = (value: unknown, provisioningUrl: string): boolean => {
	let text = ''
	try {
		text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '')
	} catch {
		text = ''
	}
	if (text === '') return false
	if (text.includes(provisioningUrl)) return true
	return passwordForms(provisioningUrl).some((password) =>
		text === password || (password.length >= CREDENTIAL_SUBSTRING_LENGTH && text.includes(password))
	)
}

/**
 * Whether a secret may be a provisioning URL, for a job that names none: a Postgres URL with a generated password. The
 * deploy refuses a shorter one anyway (`MIN_PROVISIONING_PASSWORD_LENGTH`), and an ordinary value could hold it by chance.
 */
export const mayBeProvisioningUrl = (secret: string): boolean =>
	/^postgres(?:ql)?:\/\//i.test(secret) && passwordForms(secret).some((password) => password.length >= CREDENTIAL_SUBSTRING_LENGTH)
