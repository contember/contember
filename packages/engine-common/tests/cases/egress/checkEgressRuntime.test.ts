import { expect, test } from 'bun:test'
import { checkEgressRuntime } from '../../../src'

test.each([undefined, '1.4.0', '1.10.1', '2.0.0'])('the guard may run on Node or a new enough Bun (%p)', version => {
	expect(() => checkEgressRuntime(version)).not.toThrow()
})

test.each(['1.2.9', '1.3.10', '0.8.1'])('the guard is refused on Bun %s', version => {
	expect(() => checkEgressRuntime(version)).toThrow('needs Node.js or Bun 1.4')
})
