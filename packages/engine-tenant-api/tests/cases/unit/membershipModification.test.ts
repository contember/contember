import { expect, test } from 'bun:test'
import { createMembershipModification } from '../../../src/model/service/membershipUtils.js'

const editor = (values: Record<string, string[]>) => ({
	role: 'editor',
	variables: Object.entries(values).map(([name, values]) => ({ name, values })),
})
const stored = editor({ company: ['a'], region: ['north'] })

test('leaving out a variable of a visible membership removes it', () => {
	expect(createMembershipModification([stored], [], [editor({ company: ['b'] })])).toEqual([{
		role: 'editor',
		operation: 'remove',
		variables: [{ name: 'company', append: [], remove: ['a'] }, { name: 'region', append: [], remove: ['north'] }],
	}])
})

test('leaving out a variable of an unlisted membership keeps that variable', () => {
	expect(createMembershipModification([], [stored], [editor({ company: ['b'] })])).toEqual([{
		role: 'editor',
		operation: 'update',
		variables: [{ name: 'company', append: ['b'], remove: ['a'] }],
	}])
})

test('leaving out an unlisted membership does not touch it', () => {
	expect(createMembershipModification([], [stored], [])).toEqual([])
})

test('an emptied variable is checked by the ACL even if the stored membership does not have it', () => {
	expect(createMembershipModification([], [editor({ company: ['a'] })], [editor({ company: ['a'], area: [] })])).toEqual([{
		role: 'editor',
		operation: 'remove',
		variables: [{ name: 'company', append: [], remove: ['a'] }, { name: 'area', append: [], remove: [] }],
	}])
})
