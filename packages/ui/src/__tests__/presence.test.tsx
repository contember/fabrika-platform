import { afterEach, describe, expect, test } from 'bun:test'
import { PresenceAvatars } from '../PresenceAvatars'
import { TypingLine } from '../TypingLine'
import { mount, type Mounted, query, queryAll } from './dom'

let mounted: Mounted | undefined
afterEach(async () => {
	await mounted?.unmount()
	mounted = undefined
})

describe('PresenceAvatars', () => {
	const people = ['Ada Lovelace', 'Grace Brewster Hopper', 'Žofie', '𝒜 𝒵', 'Linus', 'Ken'].map((name, index) => ({ id: String(index), name }))
	const marks = () => queryAll(mounted?.container ?? document, 'li', HTMLElement)

	test('is a named list of initials whose people a screen reader hears by name, and nothing without any', async () => {
		mounted = await mount(<PresenceAvatars people={people.slice(0, 4)} label="Also here now" />)
		expect(query(mounted.container, 'ul', HTMLElement).getAttribute('aria-label')).toBe('Also here now')
		expect(marks().map((mark) => query(mark, '[aria-hidden="true"]', HTMLElement).textContent)).toEqual(['AL', 'GH', 'Ž', '𝒜𝒵'])
		expect(marks().map((mark) => query(mark, '.fui-visually-hidden', HTMLElement).textContent)).toEqual(people.slice(0, 4).map(({ name }) => name))
		await mounted.render(<PresenceAvatars people={[]} />)
		expect(mounted.container.innerHTML).toBe('')
	})

	test('counts whoever is over the most in one mark that names them', async () => {
		mounted = await mount(<PresenceAvatars people={people} max={4} />)
		expect(marks().map((mark) => mark.title)).toEqual([...people.slice(0, 4).map(({ name }) => name), 'Linus, Ken'])
		expect(marks()[4]?.textContent).toContain('+2')
	})

	test('somebody active is told by more than a colour', async () => {
		mounted = await mount(<PresenceAvatars people={[{ id: 'a', name: 'Ada', active: true }]} activeLabel="typing" />)
		expect(marks()[0]?.title).toBe('Ada, typing')
		expect(marks()[0]?.classList.contains('fui-presence__person--active')).toBe(true)
	})
})

describe('TypingLine', () => {
	test('says who types in a region that is there before anybody does', async () => {
		mounted = await mount(<TypingLine names={[]} />)
		const line = query(mounted.container, '[role="status"]', HTMLElement)
		expect(line.textContent).toBe('')
		for (
			const [names, text] of [
				[['Ada'], 'Ada is typing…'],
				[['Ada', 'Ken'], 'Ada and Ken are typing…'],
				[['Ada', 'Ken', 'Linus'], 'Ada and 2 others are typing…'],
			] as const
		) {
			await mounted.render(<TypingLine names={names} />)
			expect(line.textContent).toBe(text)
		}
		await mounted.render(<TypingLine names={['Ada']} text={([name]) => `${name} píše`} />)
		expect(line.textContent).toBe('Ada píše')
	})
})
