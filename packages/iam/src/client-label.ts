/** Families in the order that tells them apart: every other browser also names Chrome, Safari or both. */
const BROWSERS: readonly (readonly [RegExp, string])[] = [
	[/\bEdg(?:e|A|iOS)?\//, 'Edge'],
	[/\b(?:OPR|Opera)\//, 'Opera'],
	[/\bSamsungBrowser\//, 'Samsung Internet'],
	[/\b(?:Firefox|FxiOS)\//, 'Firefox'],
	[/\b(?:Chrome|CriOS|Chromium)\//, 'Chrome'],
	[/\bSafari\//, 'Safari'],
]

/** An iPhone says "like Mac OS X" and Android says "Linux", so the narrower names come first. */
const SYSTEMS: readonly (readonly [RegExp, string])[] = [
	[/\biPhone\b/, 'iPhone'],
	[/\biPad\b/, 'iPad'],
	[/\bAndroid\b/, 'Android'],
	[/\bWindows\b/, 'Windows'],
	[/\bCrOS\b/, 'ChromeOS'],
	[/\bMac OS X\b/, 'macOS'],
	[/\bLinux\b/, 'Linux'],
]

/**
 * A browser as a person recognises it, "Chrome, Windows", from its `User-Agent`; null when neither part is known. Only
 * these fixed words are ever stored or shown, never the header, which anybody may write.
 */
export function clientLabel(userAgent: string | null): string | null {
	if (userAgent === null) return null
	const words = [BROWSERS, SYSTEMS].flatMap((names) => names.find(([pattern]) => pattern.test(userAgent))?.[1] ?? [])
	return words.length === 0 ? null : words.join(', ')
}
