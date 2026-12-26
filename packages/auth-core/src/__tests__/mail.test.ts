import { describe, expect, test } from 'bun:test'
import { filledWordsNameAddress, mailHtmlTokens, mailTemplateFormProblems, mailTemplateProblems, MAX_SIGN_IN_INTRODUCTION_LENGTH } from '../mail'

const TEXT = 'Join {{displayName}}: {{actionUrl}}'

const problemsOf = (html: string): string[] => mailTemplateProblems('invitation', { subject: 'Join us', text: TEXT, html })

describe("an application's HTML body of an IAM e-mail", () => {
	test('admits text structure, closed placeholders and links to the action, the application and a mailbox', () => {
		const html = '<h1>Welcome, {{recipient}}</h1><p><strong>{{inviterLabel}}</strong> invites you &amp; your team.<br>'
			+ '<a href="{{actionUrl}}">Accept</a> · <a href="{{appUrl}}">About</a> · <a href="mailto:help@example.test">Help</a></p>'
			+ '<ul><li>{{companyLabel}}</li></ul><hr/>'
		expect(problemsOf(html)).toEqual([])
		expect(mailHtmlTokens('<p>A <a href="{{actionUrl}}">link</a></p>')).toEqual({
			ok: true,
			tokens: [
				{ kind: 'open', name: 'p', href: null },
				{ kind: 'text', text: 'A ' },
				{ kind: 'open', name: 'a', href: '{{actionUrl}}' },
				{ kind: 'text', text: 'link' },
				{ kind: 'close', name: 'a' },
				{ kind: 'close', name: 'p' },
			],
		})
	})

	test.each([
		['a script', '<p><a href="{{actionUrl}}">x</a></p><script>alert(1)</script>'],
		['a style', '<style>p{background:url(https://evil.test/x)}</style><a href="{{actionUrl}}">x</a>'],
		['a form', '<form action="https://evil.test"><a href="{{actionUrl}}">x</a></form>'],
		['a frame', '<iframe src="https://evil.test"></iframe><a href="{{actionUrl}}">x</a>'],
		['an image, a remote resource', '<img src="https://evil.test/pixel.png"><a href="{{actionUrl}}">x</a>'],
		['an event handler', '<p onclick="alert(1)"><a href="{{actionUrl}}">x</a></p>'],
		['a style attribute', '<p style="background:url(https://evil.test/x)"><a href="{{actionUrl}}">x</a></p>'],
		['a javascript: URL', '<a href="javascript:alert(1)">x</a><a href="{{actionUrl}}">y</a>'],
		['a data: URL', '<a href="data:text/html,x">x</a><a href="{{actionUrl}}">y</a>'],
		['another origin', '<a href="https://evil.test/">x</a><a href="{{actionUrl}}">y</a>'],
		['an action URL inside a longer address', '<a href="{{actionUrl}}&x=1">x</a>'],
		['a single-quoted attribute', "<a href='{{actionUrl}}'>x</a>"],
		['an upper-case element', '<P><a href="{{actionUrl}}">x</a></P>'],
		['a comment', '<!--[if mso]><a href="https://evil.test">x</a><![endif]--><a href="{{actionUrl}}">x</a>'],
		['an unbalanced element', '<p><a href="{{actionUrl}}">x</a>'],
		['a misnested element', '<p><strong><a href="{{actionUrl}}">x</a></p></strong>'],
		['a link inside a link', '<a href="{{actionUrl}}"><a href="{{appUrl}}">x</a></a>'],
		['a bare ampersand', '<p>You & me <a href="{{actionUrl}}">x</a></p>'],
		['a bare less-than', '<p>1 < 2 <a href="{{actionUrl}}">x</a></p>'],
		['no action link', '<p>Open {{actionUrl}} yourself</p>'],
		['an unknown placeholder', '<p>{{password}} <a href="{{actionUrl}}">x</a></p>'],
	])('refuses %s', (_, html) => {
		expect(problemsOf(html).length).toBeGreaterThan(0)
	})

	test('refuses an HTML body above its byte bound, and a template without one stays as before', () => {
		expect(problemsOf(`<p>${'x'.repeat(16 * 1024)}</p><a href="{{actionUrl}}">x</a>`)).toEqual(['the HTML is longer than 16384 bytes'])
		expect(mailTemplateProblems('invitation', { subject: 'Join us', text: TEXT })).toEqual([])
	})
})

describe("the addresses in an application's wording", () => {
	const textProblems = (text: string): string[] => mailTemplateProblems('invitation', { subject: 'Join us', text })
	const wordsProblems = (html: string): string[] => problemsOf(`<p><a href="{{actionUrl}}">Accept</a></p>${html}`)
	const joined = (part: string): string =>
		`${part} joins {{actionUrl}} to other characters: leave only a space or a line break on each side of it, no bracket and no full stop`
	const named = (part: string, word: string): string =>
		`${part} names an address of its own, ${word}: write {{appUrl}} or an e-mail address, and a space after each full stop`

	test.each([
		'{{actionUrl}}',
		'Open:\n{{actionUrl}}\n\nThank you.',
		'Open:\r\n{{actionUrl}}\r\nThank you.',
		'Open: {{actionUrl}} (until {{expiry}})',
		'{{actionUrl}} {{actionUrl}}',
	])('admits the action link on its own: %j', (text) => {
		expect(textProblems(text)).toEqual([])
	})

	test.each([
		'Open {{actionUrl}}.',
		'Open ({{actionUrl}})',
		'Open <{{actionUrl}}>',
		'Open "{{actionUrl}}"',
		'Open:{{actionUrl}}',
		'{{actionUrl}}&x=1',
		'{{appUrl}}{{actionUrl}}',
		'{{actionUrl}}{{message}}',
		'{{displayName}}{{actionUrl}}',
		'{{actionUrl}} and ({{actionUrl}})',
		'Open:\u00a0{{actionUrl}}',
		'Open: \u200b{{actionUrl}}',
		'Open:\ufeff{{actionUrl}}',
	])('refuses the action link joined to something: %j', (text) => {
		expect(textProblems(text)).toEqual([joined('the text')])
	})

	test.each([
		'Portal: {{appUrl}}.',
		'({{appUrl}})',
		'Portal:{{appUrl}}help.html Portal{{appUrl}} Portal{{appUrl}}orders',
		'jan.novak@example.test, help@mail.example.test.',
		'{{appUrl}}orders/new?from=mail#top',
		'Thanks.\u200b Bye',
		'{{appUrl}}help.html, {{appUrl}}docs/help-2.pdf.',
		'E-mail:help@example.test, mailto:a@example.test,b@example.test; c.d+e@example.test',
		'Write to help@example.test, or <mailto:help@example.test>.',
		'Hello {{displayName}}.\nUntil 24.12.2026 at 10.30, version 1.2.3, a.s. and s.r.o., e.g. 1/2 and/or 3… done',
		'{{companyLabel}} {{message}} {{inviterLabel}}, {{recipient}}.',
		'Dobrý den,\n\nzveme vás. Скористайтеся посиланням.',
	])('admits the application, a mailbox and plain words: %j', (text) => {
		expect(textProblems(`${text}\n{{actionUrl}}`)).toEqual([])
	})

	test.each([
		['https://other.example/', 'https://other.example/'],
		['//other.example/x', '//other.example/x'],
		['HTTPS:other.example', 'HTTPS:other.example'],
		['http://localhost', 'http://localhost'],
		['www.other.example', 'www.other.example'],
		['other.example@x', 'other.example@x'],
		['Portal{{appUrl}}other.example/x', 'Portal…other.example/x'],
		['{{displayName}}{{appUrl}}other.example', '……other.example'],
		['other.example/path', 'other.example/path'],
		['(other.example)', '(other.example)'],
		['příklad.example', 'příklad.example'],
		['192.0.2.1/x', '192.0.2.1/x'],
		['help@other.example/x', 'help@other.example/x'],
		['other.example,help@example.test', 'other.example'],
		['https://help@other.example', 'https://help@other.example'],
		['other\u200b.ex\u00adample', 'other.example'],
		['other.\ufeffexample', 'other.example'],
		['other.\u034fexample', 'other.example'],
		['other．example', 'other.example'],
		['other。example', 'other.example'],
		['192。0。2。1', '192.0.2.1'],
		['other.भारत/x', 'other.भारत/x'],
		['｛｛https://other.example/x｝｝', '{{https://other.example/x}}'],
		['{\u200b{https://other.example/x}\u200b}', '{{https://other.example/x}}'],
		['help@x\u200bother.example', 'help@xother.example'],
		['help@x\u000cother.example', 'help@xother.example'],
		['help@x{{displayName}}other.example', 'help@x…other.example'],
		['other.{{companyLabel}}example', 'other.…example'],
		['https:/{{message}}/other', 'https:/…/other'],
		['{{displayName}}.example', '….example'],
		['other.{{displayName}}', 'other.…'],
		['other.example/{{appUrl}}', 'other.example/…'],
		['{{appUrl}}?next=https://other.example', '…?next=https://other.example'],
	])('refuses an address of its own: %j', (text, word) => {
		expect(textProblems(`See ${text} now\n{{actionUrl}}`)).toEqual([named('the text', word.slice(0, 40))])
	})

	test('holds the subject to the same addresses', () => {
		expect(mailTemplateProblems('reset', { subject: 'Password for other.example', text: '{{actionUrl}}' })).toEqual([
			named('the subject', 'other.example'),
		])
		expect(mailTemplateProblems('reset', { subject: 'Password for {{displayName}}', text: '{{actionUrl}}' })).toEqual([])
	})

	test.each([
		'<p>{{actionUrl}}</p>',
		'<p>Or copy:<br><strong>{{actionUrl}}</strong></p>',
		'<p><a href="{{actionUrl}}">{{actionUrl}}</a></p>',
		'<p><b>Note.</b> The link expires.</p><p><strong>Vítejte.</strong></p><p><b>1.</b> Open</p>',
		'<p><a href="{{actionUrl}}">Open the link.</a></p>',
		'<p>&bdquo;Vítejte.&ldquo; Until&hellip; &ndash; {{expiry}}.</p>',
		'<p>Portal: <b>{{appUrl}}help.html</b>, <i>help@example.test</i>.</p>',
		'<p>Portal: {{appUrl}}, help@example.test &amp; more.&nbsp;Thanks</p><p>Bye.</p><p>Us</p>',
	])("admits an HTML body's words: %s", (html) => {
		expect(wordsProblems(html)).toEqual([])
	})

	test.each([
		'<p>({{actionUrl}})</p>',
		'<p>Open:<b>{{actionUrl}}</b></p>',
		'<p>{{actionUrl}}<i>x</i></p>',
		'<p>{{actionUrl}}&ensp;x</p>',
		'<p>{{actionUrl}}\ue002x</p>',
		'<p>{{actionUrl}}&#xe002;x</p>',
		'<p>&quot;{{actionUrl}}&quot;</p>',
	])("refuses the action link joined to something in an HTML body's words: %s", (html) => {
		expect(wordsProblems(html)).toEqual([joined('the HTML')])
	})

	test.each([
		['<p>https://other.example</p>', 'https://other.example'],
		['<p>other<b>.example</b></p>', 'other.example'],
		['<p>https&#58;&#x2f;&sol;other</p>', 'https://other'],
		['<p>other&period;example</p>', 'other.example'],
		['<p>other&shy;.example</p>', 'other….example'],
		['<p>other.&fjlig;/x</p>', 'other.…/x'],
		['<p>help@x&ensp;other.example</p>', 'help@x…other.example'],
		['<p>help@x&ensp;other.&fjlig;</p>', 'help@x…other.…'],
		['<p>help@x&#133;other.example</p>', 'help@x…other.example'],
		['<p>&#158;.example/x</p>', '….example/x'],
		['<p>&#x9A;&#x9e;.example</p>', '…….example'],
		['<p>&#0;.example</p>', '….example'],
		['<p>help@x<i></i>other.example</p>', 'help@xother.example'],
		['<p>help@<b>other.example</b></p>', 'help@other.example'],
		['<p>&#123;&#123;https://other.example/x&#125;&#125;</p>', '{{https://other.example/x}}'],
		['<p><a href="{{appUrl}}">other.example</a></p>', 'other.example'],
		['<p>&#9999999; other.example</p>', 'other.example'],
	])("refuses an address of its own in an HTML body's words: %s", (html, word) => {
		expect(wordsProblems(html)).toEqual([named('the HTML', word)])
	})

	test('a published template is read by its form alone', () => {
		const template = { subject: 'Join us', text: 'See other.example ({{actionUrl}})' }
		expect(mailTemplateFormProblems('reset', template)).toEqual([])
		expect(mailTemplateProblems('reset', template)).toHaveLength(2)
	})
})

describe("an application's introduction to a sign-in e-mail", () => {
	const template = { subject: 'Sign in to {{displayName}}', text: 'Welcome back to {{displayName}}.\n\nSee you soon.' }
	const problems = (change: Partial<typeof template & { html: string }>): string[] => mailTemplateProblems('signIn', { ...template, ...change })

	test('is a subject and plain words with the name of the application', () => {
		expect(problems({})).toEqual([])
	})

	test('holds neither the link, the code nor any other value: IAM writes those', () => {
		for (const name of ['actionUrl', 'code', 'appUrl', 'recipient', 'expiry']) {
			for (const part of ['subject', 'text'] as const) {
				expect(problems({ [part]: `Hello {{${name}}}` })).toEqual([
					`the ${part} names {{${name}}}, which the signIn message does not fill (allowed: {{displayName}})`,
				])
			}
		}
	})

	test('has no HTML, something to say, and an end', () => {
		expect(problems({ html: '<p>Hello</p>' })).toEqual(['the HTML has no place in this message: IAM lays it out itself'])
		expect(problems({ text: ' \n' })).toEqual(['the text is empty: it introduces the message'])
		expect(problems({ text: 'x'.repeat(MAX_SIGN_IN_INTRODUCTION_LENGTH) })).toEqual([])
		expect(problems({ text: 'x'.repeat(MAX_SIGN_IN_INTRODUCTION_LENGTH + 1) })).toHaveLength(1)
	})

	test('has no address, whole or made with the name', () => {
		for (const words of ['Open https://pages.example.test/', '{{displayName}}.example', 'https://{{displayName}}']) {
			for (const part of ['subject', 'text'] as const) {
				expect(problems({ [part]: words })).toEqual([expect.stringContaining(`the ${part} names an address of its own`)])
			}
		}
	})
})

test('filled words name an address where a value brings one, and none for a mailbox', () => {
	for (const text of ['https://pages', 'Portal example.test', 'At 10.0.0.12', 'exam\u200bple.test']) {
		expect([text, filledWordsNameAddress(text)]).toEqual([text, true])
	}
	for (const text of ['', 'Portal', 'Café Müller, s.r.o.', 'help@example.test', 'Welcome back. Sign in below.']) {
		expect([text, filledWordsNameAddress(text)]).toEqual([text, false])
	}
})
