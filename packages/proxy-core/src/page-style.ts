import type { BrandImage, InstallationBrand } from './brand'

/**
 * The one stylesheet of every page fabrika renders outside the console and an application's own interface: IAM's
 * sign-in, account, invitation and consent pages, Control's GitHub handoff, and the proxy's error pages (`./pages`).
 * Each page fills the window: the mark and the page's own words at the left on the floor, a navy wall with a door in it
 * at the right (`doorArt`), and fabrika named once, quietly, in a footer. The wall is navy in both
 * schemes, because the door's light reads only against a dark wall; what follows the scheme is the side a person reads
 * and types on. On a narrow window the words come first and the wall takes what is left under them. Buttons are the console's:
 * outlined, and the brand blue fills only the page's one constructive step, the first button of a form or of its `.actions` row.
 * `pageBody` writes the frame, so every page has the same one; the account page, which a person works on, takes
 * `WORKSPACE_STYLE` after this one and `workspaceBody` instead. `page-style.test.ts` fails when a token here drifts from
 * the console's.
 *
 * It imports nothing at runtime and loads nothing: every page that carries it admits only its own inline style, so the
 * console's IBM Plex is used where the machine has it and a system face otherwise. The values the console mixes with
 * `color-mix()` are written out here, and `light-dark()` is a media query, because these pages reach every browser
 * that follows a sign-in link, not only the console's.
 *
 * The proxy's Caddy configuration serves it inside a `static_response` body, where Caddy expands `{name}`
 * placeholders. Every block therefore opens with `{` and a newline, never `{` and a name.
 */
export const PAGE_STYLE = `
:root {
	color-scheme: light dark;
	--navy: #172e72;
	--mist: #c0cbe3;
	--floor: #f8f9fc;
	--logo: #2844c5;
	--recess: #f3f4fa;
	--plate: #ffffff;
	--plate-raised: #ffffff;
	--rule-soft: rgba(30, 33, 48, 0.08);
	--rule: rgba(30, 33, 48, 0.13);
	--rule-strong: rgba(30, 33, 48, 0.28);
	--control: #ffffff;
	--control-rule: rgba(30, 33, 48, 0.26);
	--field-rule: rgba(30, 33, 48, 0.51);
	--control-hover: #f3f4fa;
	--ink: #090a0f;
	--ink-2: #3e404d;
	--ink-3: #5d5f6a;
	--ink-4: #666872;
	--engrave: #5d5f6a;
	--brand: #2844c5;
	--brand-hover: #223aa4;
	--brand-on: #ffffff;
	--blueprint: #2844c5;
	--blueprint-hover: #2238a1;
	--blueprint-wash: rgba(40, 68, 197, 0.08);
	--rule-focus: rgba(40, 68, 197, 0.26);
	--lamp-stop: #bf2f2f;
	--wash-stop: rgba(191, 47, 47, 0.09);
	--rule-stop: rgba(191, 47, 47, 0.45);
	--r-0: 4px;
	--r-1: 6px;
	--r-2: 8px;
	--r-wall: 24px;
	--font-ui: 'IBM Plex Sans Variable', 'IBM Plex Sans', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif;
	--font-mono: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

@media (prefers-color-scheme: dark) {
	:root {
		--floor: #090a0f;
		--logo: #ffffff;
		--recess: #13151c;
		--plate: #0d0f15;
		--plate-raised: #161820;
		--rule-soft: rgba(238, 240, 250, 0.08);
		--rule: rgba(238, 240, 250, 0.14);
		--rule-strong: rgba(238, 240, 250, 0.3);
		--control: #12141b;
		--control-rule: rgba(238, 240, 250, 0.26);
		--field-rule: rgba(238, 240, 250, 0.38);
		--control-hover: #1a1c25;
		--ink: #eef0fa;
		--ink-2: #c0c2cb;
		--ink-3: #9ea0a8;
		--ink-4: #92949c;
		--engrave: #9ea0a8;
		--blueprint: #8293dd;
		--blueprint-hover: #a9b4e8;
		--blueprint-wash: rgba(130, 147, 221, 0.16);
		--rule-focus: rgba(130, 147, 221, 0.4);
		--lamp-stop: #f4736f;
		--wash-stop: rgba(244, 115, 111, 0.14);
		--rule-stop: rgba(244, 115, 111, 0.45);
	}
}

*, *::before, *::after {
	box-sizing: border-box;
}

[hidden] {
	display: none !important;
}

html {
	-webkit-text-size-adjust: 100%;
	text-size-adjust: 100%;
}

/* The page and its footer fill the window; a page taller than the window grows down. */
body {
	display: grid;
	grid-template-rows: 1fr auto;
	min-height: 100vh;
	min-height: 100dvh;
	margin: 0;
	padding: 1rem;
	background: var(--floor);
	color: var(--ink);
	font: 400 0.875rem/1.5 var(--font-ui);
	font-variant-numeric: tabular-nums;
	-webkit-font-smoothing: antialiased;
	-moz-osx-font-smoothing: grayscale;
}

::selection {
	background: var(--blueprint-wash);
}

main {
	display: grid;
	grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
	width: 100%;
	margin: 0;
	color: var(--ink-2);
	overflow-wrap: anywhere;
}

.copy {
	width: 100%;
	min-width: 0;
	max-width: 34rem;
	margin: auto;
	padding: 2.5rem 3rem;
}

.copy > :last-child {
	margin-bottom: 0;
}

.brand {
	margin: 0 0 2.5rem;
	color: var(--logo);
}

.brand svg {
	display: block;
}

/* The client's logo (ADR-0066), whatever its proportions: a wordmark runs wide, a symbol tall. */
.brand img {
	display: block;
	max-width: min(100%, 14rem);
	max-height: 4rem;
	width: auto;
	height: auto;
}

/* The wall with the door; what of the light runs past the wall is cut at its edge. */
.art {
	position: relative;
	min-height: 11rem;
	overflow: hidden;
	background: var(--navy);
	border-radius: var(--r-wall);
}

.door {
	position: absolute;
	inset: 0;
	display: block;
	width: 100%;
	height: 100%;
	overflow: visible;
}

.door-opening {
	fill: #ffffff;
}

.door-light {
	fill: var(--mist);
}

.door-leaf {
	fill: #2f4482;
}

/* The door moves once, on arrival: it opens from ajar (a seventh of the opening), and on a refusal it closes from open to
   shut. Either is one movement: every part has the same delay, duration and curve, and each moves in proportion to the
   opening's width, so the light is as wide at the door's foot as the opening is at every moment. How the parts are drawn
   for that is at doorArt. */
.door-opens .door-edge,
.door-opens .door-opening,
.door-opens .door-light,
.door-opens .door-leaf {
	animation: 0.9s cubic-bezier(0.4, 0.2, 0.4, 1) 0.12s backwards;
}

.door-opens .door-edge {
	animation-name: door-edge;
}

.door-opens .door-opening {
	animation-name: door-opening;
}

.door-opens .door-light {
	animation-name: door-light;
}

/* Under the opening, which covers it once the door is open. */
.door-opens .door-leaf {
	opacity: 0;
	animation-name: door-leaf;
}

/* The window over the opening slides off it, and the opening slides back by as much, so it stays where it is. */
@keyframes door-edge {
	from {
		transform: translateX(73px);
	}
	to {
		transform: translateX(1px);
	}
}

@keyframes door-opening {
	from {
		transform: translateX(-73px);
	}
	to {
		transform: translateX(-1px);
	}
}

@keyframes door-light {
	from {
		transform: scaleY(0.142857);
	}
	to {
		transform: scaleY(1);
	}
}

@keyframes door-leaf {
	from {
		opacity: 1;
	}
	to {
		opacity: 1;
	}
}

/* Only the leaf is left to see of a shut door, so it is lighter there. */
.door-closes .door-leaf {
	fill: #3b5297;
}

/* Shut is how the closing door rests, so with reduced motion it is shut at once. The opening and the light are hidden
   then, not only narrowed to nothing: Safari leaves a thin line of an opening that is only clipped away. */
.door-closes .door-edge,
.door-closes .door-opening,
.door-closes .door-light {
	animation: 0.75s cubic-bezier(0.4, 0.2, 0.4, 1) 0.12s backwards;
}

.door-closes .door-edge {
	visibility: hidden;
	transform: translateX(85px);
	animation-name: door-edge-shut;
}

.door-closes .door-opening {
	transform: translateX(-85px);
	animation-name: door-opening-shut;
}

.door-closes .door-light {
	visibility: hidden;
	transform: scaleY(0);
	animation-name: door-light-shut;
}

@keyframes door-edge-shut {
	from {
		visibility: visible;
		transform: translateX(1px);
	}
	to {
		visibility: visible;
		transform: translateX(85px);
	}
}

@keyframes door-opening-shut {
	from {
		transform: translateX(-1px);
	}
	to {
		transform: translateX(-85px);
	}
}

@keyframes door-light-shut {
	from {
		visibility: visible;
		transform: scaleY(1);
	}
	to {
		visibility: visible;
		transform: scaleY(0);
	}
}

.made-with {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 1rem;
	width: 100%;
	margin: 1rem auto 0;
	padding-inline: 0.5rem;
	color: var(--ink-3);
	font-size: 0.75rem;
}

.runs-on {
	display: inline-flex;
	align-items: center;
	gap: 0.3125rem;
}

.runs-on svg {
	display: block;
}

.eyebrow {
	margin: 0 0 0.75rem;
	color: var(--ink-3);
	font-size: 0.8125rem;
	font-weight: 500;
}

h1 {
	margin: 0 0 1rem;
	font-size: clamp(2.125rem, 4vw, 3.25rem);
	font-weight: 300;
	line-height: 1.08;
	letter-spacing: -0.04em;
	color: var(--ink);
	text-wrap: balance;
}

h2 {
	margin: 1.25rem 0 0.125rem;
	color: var(--ink);
	font-size: 0.9375rem;
	font-weight: 600;
	line-height: 1.4;
}

p {
	max-width: 34rem;
	margin: 0 0 0.75rem;
	color: var(--ink-2);
	font-size: 0.9375rem;
	line-height: 1.6;
	text-wrap: pretty;
}

strong {
	color: var(--ink);
	font-weight: 600;
}

a {
	color: var(--blueprint);
	text-decoration: none;
	border-radius: 2px;
}

a:hover {
	color: var(--blueprint-hover);
	text-decoration: underline;
	text-underline-offset: 2px;
	text-decoration-thickness: 1px;
}

:focus-visible {
	outline: 2px solid var(--blueprint);
	outline-offset: 2px;
}

code {
	padding: 0.1em 0.35em;
	font-family: var(--font-mono);
	font-size: 0.92em;
	background: var(--recess);
	border-radius: var(--r-0);
}

/* An address under a heading: secondary, small, and broken anywhere rather than overflowing. */
.uri {
	margin: 0 0 0.5rem;
	color: var(--ink-3);
	font-family: var(--font-mono);
	font-size: 0.75rem;
	overflow-wrap: anywhere;
}

/* A device's code, large enough to compare with the terminal at a glance. */
.user-code {
	padding: 0.75rem 1rem;
	border: 1px solid var(--rule);
	border-radius: var(--r-2);
	font-size: 0.875rem;
}

.user-code code {
	display: block;
	margin-top: 0.25rem;
	padding: 0;
	color: var(--ink);
	font-size: 1.75rem;
	letter-spacing: 0.08em;
	background: none;
}

ul {
	margin: 0 0 0.75rem;
	padding: 0;
	list-style: none;
	border: 1px solid var(--rule);
	border-radius: var(--r-2);
	font-size: 0.875rem;
}

li {
	padding: 0.5rem 0.75rem;
	color: var(--ink-2);
}

li + li {
	border-top: 1px solid var(--rule);
}

/* A row of a name and its qualifier, the qualifier at the right and under the name when the row is narrow. */
.rows li {
	display: flex;
	flex-wrap: wrap;
	justify-content: space-between;
	gap: 0.25rem 1rem;
}

.rows li > span {
	color: var(--ink-3);
}

hr {
	margin: 1.25rem 0;
	border: 0;
	border-top: 1px solid var(--rule);
}

form {
	display: grid;
	gap: 1rem;
	margin: 1rem 0 0;
}

h1 + form {
	margin-top: 1.75rem;
}

form + p {
	margin: 1rem 0 0;
}

label {
	display: grid;
	gap: 0.375rem;
	color: var(--ink-2);
	font-size: 0.8125rem;
	font-weight: 600;
}

fieldset {
	display: grid;
	gap: 0.5rem;
	min-width: 0;
	margin: 0;
	padding: 0;
	border: 0;
}

legend {
	margin: 0 0 0.5rem;
	padding: 0;
	color: var(--ink-2);
	font-size: 0.8125rem;
	font-weight: 600;
}

/* A radio or a checkbox with its words at its right. */
.choice {
	display: flex;
	align-items: center;
	gap: 0.5rem;
	color: var(--ink);
	font-size: 0.875rem;
	font-weight: 400;
	cursor: pointer;
}

input {
	width: 100%;
	min-width: 0;
	min-height: 2.5rem;
	margin: 0;
	padding: 0.375rem 0.75rem;
	font: inherit;
	font-size: 0.875rem;
	font-weight: 400;
	color: var(--ink);
	background: var(--control);
	border: 1px solid var(--field-rule);
	border-radius: var(--r-1);
	transition: border-color 0.12s ease, box-shadow 0.12s ease;
}

input::placeholder {
	color: var(--ink-4);
}

input:hover {
	border-color: var(--ink-4);
}

input:focus {
	outline: none;
	border-color: var(--blueprint);
	box-shadow: 0 0 0 3px var(--rule-focus);
}

input[type='radio'],
input[type='checkbox'] {
	flex: none;
	width: 1rem;
	height: 1rem;
	min-height: 0;
	padding: 0;
	accent-color: var(--blueprint);
	box-shadow: none;
}

input[type='radio']:focus-visible,
input[type='checkbox']:focus-visible {
	outline: 2px solid var(--blueprint);
	outline-offset: 2px;
}

button,
.button {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	justify-self: start;
	gap: 0.375rem;
	min-height: 2.5rem;
	margin: 0;
	padding: 0.375rem 1.125rem;
	font: inherit;
	font-size: 0.875rem;
	font-weight: 500;
	/* Some buttons carry a person's e-mail or an account's name, which wraps rather than widens the page. */
	max-width: 100%;
	overflow-wrap: anywhere;
	text-align: center;
	text-decoration: none;
	color: var(--ink);
	background: var(--control);
	border: 1px solid var(--control-rule);
	border-radius: var(--r-1);
	cursor: pointer;
	transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

button:hover,
.button:hover {
	color: var(--ink);
	text-decoration: none;
	background: var(--control-hover);
	border-color: var(--rule-strong);
}

form > button:first-of-type,
.actions > button:first-of-type,
.actions > a.button:first-child {
	color: var(--brand-on);
	background: var(--brand);
	border-color: var(--brand);
}

form > button:first-of-type:hover,
.actions > button:first-of-type:hover,
.actions > a.button:first-child:hover {
	color: var(--brand-on);
	background: var(--brand-hover);
	border-color: var(--brand-hover);
}

/* A form's decisions in one row, the constructive one first. */
.actions {
	display: flex;
	flex-wrap: wrap;
	gap: 0.5rem;
}

.actions > button {
	min-width: 6.5rem;
}

/* The sign-in page with the identity provider first: its button is the one filled, and the other ways stand quietly under it. */
h1 + .actions:has(+ .otherwise) {
	margin-top: 1.75rem;
}

/*
 * "Sign in with Microsoft" as Microsoft's branding guidelines measure and colour it. They allow a light and a dark button:
 * beside another first step it takes the page's scheme, and as the page's first step the one that stands out from it.
 */
.button.microsoft {
	--ms-ink: #5e5e5e;
	--ms-fill: #ffffff;
	--ms-fill-hover: #f3f3f3;
	--ms-edge: #8c8c8c;
	gap: 12px;
	min-height: 41px;
	padding: 0 12px;
	font-family: 'Segoe UI', var(--font-ui);
	font-size: 15px;
	font-weight: 600;
}

.button.microsoft > svg {
	flex: none;
}

.actions > .button.microsoft {
	--ms-ink: #ffffff;
	--ms-fill: #2f2f2f;
	--ms-fill-hover: #454545;
	--ms-edge: #2f2f2f;
}

@media (prefers-color-scheme: dark) {
	.button.microsoft {
		--ms-ink: #ffffff;
		--ms-fill: #2f2f2f;
		--ms-fill-hover: #454545;
		--ms-edge: #2f2f2f;
	}

	.actions > .button.microsoft {
		--ms-ink: #5e5e5e;
		--ms-fill: #ffffff;
		--ms-fill-hover: #f3f3f3;
		--ms-edge: #8c8c8c;
	}
}

.button.microsoft,
.actions > a.button.microsoft:first-child {
	color: var(--ms-ink);
	background: var(--ms-fill);
	border-color: var(--ms-edge);
}

.button.microsoft:hover,
.actions > a.button.microsoft:first-child:hover {
	color: var(--ms-ink);
	background: var(--ms-fill-hover);
	border-color: var(--ms-edge);
}

.otherwise form > button:first-of-type {
	color: var(--ink);
	background: var(--control);
	border-color: var(--control-rule);
}

.otherwise form > button:first-of-type:hover {
	color: var(--ink);
	background: var(--control-hover);
	border-color: var(--rule-strong);
}

/* A disclosure that reads as a link. */
.otherwise summary {
	width: fit-content;
	margin: 1rem 0 0;
	padding: 0.25rem 0;
	color: var(--blueprint);
	font-size: 0.9375rem;
	list-style: none;
	border-radius: 2px;
	cursor: pointer;
}

.otherwise summary::-webkit-details-marker {
	display: none;
}

.otherwise summary:hover {
	color: var(--blueprint-hover);
	text-decoration: underline;
	text-underline-offset: 2px;
	text-decoration-thickness: 1px;
}

.otherwise .error {
	margin: 0.75rem 0 0;
}

.password {
	display: flex;
	background: var(--control);
	border: 1px solid var(--field-rule);
	border-radius: var(--r-1);
	transition: border-color 0.12s ease, box-shadow 0.12s ease;
}

.password:hover {
	border-color: var(--ink-4);
}

.password:focus-within {
	border-color: var(--blueprint);
	box-shadow: 0 0 0 3px var(--rule-focus);
}

.password input {
	flex: 1;
	min-height: calc(2.5rem - 2px);
	background: transparent;
	border: 0;
	box-shadow: none;
}

.password button {
	flex: none;
	min-height: 0;
	margin: 0.25rem;
	padding: 0 0.625rem;
	font-size: 0.75rem;
	color: var(--blueprint);
	background: transparent;
	border: 0;
}

.password button:hover {
	color: var(--blueprint);
	background: var(--blueprint-wash);
}

.error {
	display: flex;
	gap: 0.625rem;
	padding: 0.75rem 1rem;
	color: var(--ink);
	background: var(--wash-stop);
	border-radius: var(--r-2);
}

.error::before {
	content: '';
	flex: none;
	width: 0.5rem;
	height: 0.5rem;
	margin-top: 0.55em;
	border-radius: 50%;
	background: var(--lamp-stop);
	box-shadow: 0 0 0 3px var(--wash-stop);
}

/* On a narrow window the words come first and the wall takes the rest of it, so a form is never pushed down. */
@media (max-width: 52rem) {
	main {
		grid-template-columns: minmax(0, 1fr);
		grid-template-rows: auto minmax(11rem, 1fr);
	}

	.copy {
		padding: 2rem 1.5rem;
	}
}

@media (max-width: 40rem) {
	.copy {
		padding: 1rem 0.5rem 1.75rem;
	}

	.brand {
		margin-bottom: 1.5rem;
	}

	/* A smaller input makes a phone zoom the page in when it is focused. */
	input {
		font-size: 1rem;
	}
}

@media (prefers-reduced-motion: reduce) {
	* {
		animation: none !important;
		transition: none !important;
	}
}
`

/**
 * The second frame, for a page a person works on rather than passes through (IAM's account page): no panel and no art,
 * the brand in a bar across the top as the console's rail carries it, and the page's sections on plates in one column as
 * wide as the console's content, with the console's page head, tables, chips, quiet destructive buttons and dialog.
 * It follows `PAGE_STYLE` under the same nonce and overrides only what the frame changes. Every block opens with `{` and
 * a newline, as there.
 */
export const WORKSPACE_STYLE = `
body {
	display: block;
	padding: 0;
}

/* The bar's mark lines up with the content column under it. */
.topbar {
	display: flex;
	align-items: center;
	min-height: 4rem;
	padding: 0 max(1.5rem, calc((100% - 72rem) / 2));
	border-bottom: 1px solid var(--rule);
	color: var(--logo);
}

.topbar svg,
.topbar img {
	display: block;
}

.topbar img {
	max-width: 10rem;
	max-height: 1.75rem;
	width: auto;
	height: auto;
}

main.workspace {
	display: block;
	max-width: 75rem;
	margin: 0 auto;
	padding: 2rem 1.5rem 1rem;
	overflow-wrap: normal;
}

.workspace + .made-with {
	max-width: 75rem;
	margin: 0 auto;
	padding: 0 1.5rem 2rem;
}

.workspace h1 {
	margin: 0;
	font-size: 1.375rem;
	font-weight: 600;
	line-height: 1.3;
	letter-spacing: -0.014em;
}

.page-head {
	margin: 0 0 1.25rem;
}

.subtitle {
	max-width: none;
	margin: 0.5rem 0 0;
	color: var(--ink-3);
	font-size: 0.8125rem;
}

/* The page's sections, as links: each section stays on the page, so this is a way down it, not a set of tabs. */
.section-nav {
	display: flex;
	flex-wrap: wrap;
	gap: 0 1.5rem;
	margin: 0 0 1.5rem;
	border-bottom: 1px solid var(--rule);
}

.section-nav a {
	display: inline-flex;
	align-items: center;
	gap: 0.375rem;
	margin-bottom: -1px;
	padding: 0.5rem 0;
	color: var(--ink-2);
	font-size: 0.8125rem;
	font-weight: 500;
	border-bottom: 2px solid transparent;
	border-radius: 0;
}

.section-nav a:hover {
	color: var(--ink);
	text-decoration: none;
	border-bottom-color: var(--rule-strong);
}

.count {
	color: var(--ink-3);
	font-size: 0.8125rem;
	font-weight: 400;
}

/* Read by a screen reader, not shown: a column header whose cells are self-explaining buttons. */
.sr-only {
	position: absolute;
	width: 1px;
	height: 1px;
	padding: 0;
	margin: -1px;
	overflow: hidden;
	clip: rect(0, 0, 0, 0);
	white-space: nowrap;
	border: 0;
}

/* An outcome at the top of the section it concerns, on a wash that stands out of the plate. */
.card-body > .notice {
	max-width: none;
	margin: 0 0 1rem;
	padding: 0.75rem 1rem;
	color: var(--ink);
	background: var(--blueprint-wash);
	border-radius: var(--r-2);
	font-size: 0.875rem;
}

.card-body > .notice.error {
	background: var(--wash-stop);
}

.card {
	margin: 0 0 1.5rem;
	background: var(--plate);
	border: 1px solid var(--rule);
	border-radius: 10px;
	scroll-margin-top: 1rem;
}

.card-head {
	display: flex;
	align-items: baseline;
	gap: 0.5rem;
	padding: 1rem 1.5rem 0;
}

.card-head h2 {
	margin: 0;
	font-size: 0.9375rem;
	font-weight: 500;
	letter-spacing: -0.005em;
}

.card-body {
	padding: 0.5rem 1.5rem 1.25rem;
}

.card-body > p,
.hint {
	max-width: 74ch;
	color: var(--ink-3);
	font-size: 0.8125rem;
	line-height: 1.55;
}

.card-body > p {
	margin: 0 0 0.75rem;
}

.card-body > :last-child {
	margin-bottom: 0;
}

table {
	width: 100%;
	margin: 0 0 1rem;
	border-collapse: collapse;
	font-size: 0.875rem;
}

th,
td {
	padding: 0.625rem 0.75rem;
	text-align: left;
	vertical-align: top;
	border-bottom: 1px solid var(--rule-soft);
}

:is(th, td):first-child {
	padding-left: 0;
}

:is(th, td):last-child {
	padding-right: 0;
}

/* The plate's own edge closes a table that ends it. */
.card-body > table:last-child > tbody:last-child > tr:last-child > :is(th, td) {
	border-bottom: 0;
}

thead th {
	padding-top: 0.75rem;
	padding-bottom: 0.5rem;
	border-bottom-color: var(--rule);
	color: var(--engrave);
	font-size: 0.75rem;
	font-weight: 500;
	white-space: nowrap;
}

th.grow {
	width: 100%;
}

/* One application's rows under its name: what reaches what reads down the table. */
tbody th[scope='rowgroup'] {
	padding-top: 1.25rem;
	color: var(--ink);
	font-size: 0.8125rem;
	font-weight: 600;
	border-bottom-color: var(--rule);
}

td {
	color: var(--ink-2);
}

td.when {
	font-size: 0.8125rem;
	white-space: nowrap;
}

td.act {
	text-align: right;
	white-space: nowrap;
}

td.act form {
	display: inline-block;
	margin: 0;
}

.line {
	display: block;
	margin-top: 0.125rem;
	color: var(--ink-3);
	font-size: 0.8125rem;
}

.chips {
	display: flex;
	flex-wrap: wrap;
	gap: 0.25rem;
	margin-top: 0.25rem;
}

.chip {
	display: inline-flex;
	align-items: center;
	padding: 0.0625rem 0.375rem;
	color: var(--ink-2);
	background: var(--recess);
	border: 1px solid var(--rule);
	border-radius: var(--r-0);
	font-family: var(--font-mono);
	font-size: 0.6875rem;
	font-weight: 500;
	line-height: 1.55;
	white-space: nowrap;
}

/* Diagnostic detail off the main path: folded under one summary line. */
details {
	margin-top: 0.375rem;
}

summary {
	width: fit-content;
	padding: 0.25rem 0;
	color: var(--ink-3);
	font-size: 0.75rem;
	cursor: pointer;
}

summary:hover {
	color: var(--ink);
}

dl {
	display: grid;
	grid-template-columns: max-content minmax(0, 1fr);
	gap: 0.25rem 0.75rem;
	margin: 0.5rem 0 0;
	font-size: 0.75rem;
}

dt {
	color: var(--ink-3);
}

dd {
	margin: 0;
	overflow-wrap: anywhere;
}

dd code {
	display: block;
	width: fit-content;
	max-width: 100%;
}

dd code + code {
	margin-top: 0.25rem;
}

/* Destructive is quiet: it never out-shouts the constructive step, and confirms in a dialog that explains it. */
main.workspace button.danger,
dialog button.danger {
	color: var(--lamp-stop);
	background: none;
	border-color: transparent;
	font-weight: 500;
}

main.workspace button.danger:hover,
dialog button.danger:hover {
	color: var(--lamp-stop);
	background: var(--wash-stop);
	border-color: var(--rule-stop);
}

dialog button.danger.strong {
	background: var(--wash-stop);
	border-color: var(--rule-stop);
	font-weight: 600;
}

/* Fixed words in a table cell or beside a field: they keep their line, and the column beside them gives way. */
main.workspace button {
	max-width: none;
	white-space: nowrap;
}

main.workspace button.small {
	min-height: 1.75rem;
	padding: 0.1875rem 0.5rem;
	font-size: 0.75rem;
}

/* A quiet button has no box to see, so its word takes the edge the text around it stands on. */
.card-body > form > button.danger.small {
	margin-left: calc(-0.5rem - 1px);
}

td.act button.danger.small {
	margin-right: calc(-0.5rem - 1px);
}

/* A one-field form in a row: the field, its button beside it, the hint under both. */
.inline-form {
	grid-template-columns: minmax(0, 22rem) auto;
	align-items: end;
	gap: 0.375rem 0.75rem;
	margin-top: 0.75rem;
}

.inline-form .hint {
	grid-column: 1 / -1;
	margin: 0;
}

.subhead {
	margin: 1.25rem 0 0;
	color: var(--ink);
	font-size: 0.8125rem;
	font-weight: 600;
}

dialog {
	width: min(32rem, calc(100% - 2rem));
	padding: 0;
	color: var(--ink-2);
	background: var(--plate-raised);
	border: 1px solid var(--rule);
	border-radius: var(--r-2);
	box-shadow: 0 1px 2px rgba(9, 10, 15, 0.08), 0 16px 40px -12px rgba(9, 10, 15, 0.2);
}

dialog::backdrop {
	background: rgba(9, 10, 15, 0.36);
}

dialog form {
	display: block;
	margin: 0;
}

dialog h2 {
	margin: 0;
	padding: 1.5rem 1.5rem 0;
	font-size: 1.125rem;
	font-weight: 500;
	line-height: 1.35;
	letter-spacing: -0.01em;
}

dialog p {
	margin: 1.25rem 1.5rem 0;
	font-size: 0.875rem;
}

/* One fact per line; a value (a date) never breaks inside. */
dialog .dialog-detail {
	margin-top: 0.75rem;
	color: var(--ink-3);
	font-size: 0.8125rem;
}

dialog .dialog-detail .fact {
	display: block;
}

dialog .dialog-detail .value {
	white-space: nowrap;
}

.dialog-actions {
	display: flex;
	justify-content: flex-end;
	gap: 0.5rem;
	padding: 1.25rem 1.5rem;
}

@media (prefers-color-scheme: dark) {
	dialog {
		box-shadow: 0 1px 2px rgba(0, 0, 0, 0.5), 0 16px 40px -12px rgba(0, 0, 0, 0.7);
	}

	dialog::backdrop {
		background: rgba(0, 0, 0, 0.6);
	}
}

/* On a phone each row of a table stacks its cells, each under the column's name. */
@media (max-width: 40rem) {
	.topbar {
		padding: 0 1rem;
	}

	main.workspace {
		padding: 1.5rem 1rem 1rem;
	}

	.workspace + .made-with {
		padding: 0 1rem 1.5rem;
	}

	.card-head,
	.card-body {
		padding-left: 1rem;
		padding-right: 1rem;
	}

	table.stack thead {
		display: none;
	}

	table.stack,
	table.stack tbody,
	table.stack tr,
	table.stack th,
	table.stack td {
		display: block;
	}

	table.stack tr {
		padding: 0.625rem 0;
		border-bottom: 1px solid var(--rule-soft);
	}

	table.stack tr:has(> th) {
		padding-bottom: 0;
	}

	table.stack :is(th, td) {
		padding: 0.125rem 0;
		border: 0;
	}

	table.stack td[data-label]::before {
		content: attr(data-label);
		display: inline-block;
		min-width: 7.5rem;
		color: var(--ink-3);
		font-size: 0.75rem;
	}

	.card-body > table.stack:last-child > tbody:last-child > tr:last-child {
		padding-bottom: 0;
		border-bottom: 0;
	}

	table.stack td.act {
		padding-top: 0.375rem;
		text-align: left;
	}

	table.stack td.act button.danger.small {
		margin: 0 0 0 calc(-0.5rem - 1px);
	}

	.inline-form {
		grid-template-columns: minmax(0, 1fr);
		align-items: stretch;
	}
}
`

/**
 * The brand over a page's words: the installation's client logo where it has one (ADR-0066), the designer's mark
 * otherwise. The dark variant takes over on a dark page; without one, the light logo stands on the dark floor as it is.
 */
export function pageArt(brand: InstallationBrand | null): string {
	if (brand === null) return brandMark(40)
	const dark = brand.dark === undefined ? '' : `<source media="(prefers-color-scheme: dark)" srcset="${dataUri(brand.dark)}">`
	return `<picture>${dark}<img src="${dataUri(brand.light)}" alt=""></picture>`
}

/** `brandImageDataUri` of `./brand`, written here so this module stays without a runtime import. Base64 holds no `{`. */
function dataUri(image: BrandImage): string {
	return `data:${image.type};base64,${image.base64}`
}

/** The designer's mark, as the console's `BrandMark` draws it: `height` tall and a hair narrower. */
export function brandMark(height: number): string {
	return `<svg width="${
		Math.round((height * 94) / 98)
	}" height="${height}" viewBox="0 0 94 98" fill="currentColor" aria-hidden="true" focusable="false"><path d="M0 31 53 0 94 22 94 98 54 98 54 31 25 48 25 98 0 98Z"/></svg>`
}

/**
 * The door in the wall: the opening and the light it lets out, seen from the
 * side at the angle of the mark's own gate. An `open` door stands still, one that `opens` ends as the open one, and one
 * that `closes` starts as the open one and ends shut, its leaf alone in the wall.
 *
 * The two that move are drawn so that plain transforms move them (Safari animates no `d`):
 *
 * - The light, `M330 600 414 604 -1086 1483 -1086 861Z`, is written in axes of its own: from the hinge's foot (414 604),
 *   x runs along the light's right ray, which never moves, and y along the foot of the opening. Its `scaleY` is therefore
 *   the share of the opening that is open. A step in either axis is one unit long: a browser draws a moving shape at its
 *   own scale and stretches it, so longer steps blur the light's edge.
 * - The opening is seen through a window, the inner `<svg>`, whose left side is the door's edge. The window starts one
 *   unit left of the opening, so at rest it cuts nothing off.
 */
function doorArt(door: 'opens' | 'open' | 'closes'): string {
	const shapes = door === 'open'
		? '<path class="door-light" d="M330 600 414 604 -1086 1483 -1086 861Z"/><path class="door-opening" d="M330 250 414 201 414 604 330 600Z"/>'
		: '<path class="door-leaf" d="M330 250 414 201 414 604 330 600Z"/><g transform="matrix(-.862776 .505587 -.998868 -.047565 414 604)"><path class="door-light" d="M0 84.0952 0 0 1738.574 0 600.778 982.775Z"/></g><g class="door-edge"><svg x="329" width="100" height="800"><path class="door-opening" d="M1 250 85 201 85 604 1 600Z"/></svg></g>'
	return `<svg class="door door-${door}" viewBox="0 0 600 800" aria-hidden="true" focusable="false">${shapes}</svg>`
}

/** What the frame says beside the content: who runs the page, and how the page answered. */
export interface PageFooter {
	/** The words before the mark and the name: "Runs on" in English. */
	readonly runsOn: string
	/** The status in the footer, for whoever reports it. A page that shows one is refused. */
	readonly status?: string
	/** A refusal or a failure that shows no status in its footer: the door closes. */
	readonly refused?: boolean
	/** A form shown again after a mistake: the person is here already, so the door is open and does not open again. */
	readonly again?: boolean
}

/**
 * The body every page in this stylesheet has: the brand (`pageArt`) over the page's `content` at the left, the wall with
 * the door at the right, and the footer, which names fabrika whatever the brand is. The door of a refusal or a failure
 * (`refused`, or a `status` in the footer) closes once, on arrival; any other opens once, on arrival, unless the
 * page is shown `again`. Every value is markup the caller has already escaped; the brand
 * is checked where it was written and again where it was read.
 */
export function pageBody(content: string, footer: PageFooter, brand: InstallationBrand | null = null): string {
	const door = footer.refused === true || footer.status !== undefined ? 'closes' : footer.again === true ? 'open' : 'opens'
	return `<main>
<div class="copy">
<div class="brand" aria-hidden="true">${pageArt(brand)}</div>
${content}
</div>
<div class="art" aria-hidden="true">${doorArt(door)}</div>
</main>
${madeWith(footer)}`
}

/**
 * The body of a page in `WORKSPACE_STYLE`: the brand in the bar at the top (the client logo where the installation has
 * one, the mark otherwise), the page's `content` under it, and the same footer. Every value is markup the caller has
 * already escaped.
 */
export function workspaceBody(content: string, footer: PageFooter, brand: InstallationBrand | null = null): string {
	return `<header class="topbar"><span aria-hidden="true">${brand === null ? brandMark(24) : pageArt(brand)}</span></header>
<main class="workspace">
${content}
</main>
${madeWith(footer)}`
}

function madeWith(footer: PageFooter): string {
	const status = footer.status === undefined ? '' : `<span class="status">${footer.status}</span>`
	return `<footer class="made-with"><span class="runs-on">${footer.runsOn} ${brandMark(12)} fabrika</span>${status}</footer>`
}
