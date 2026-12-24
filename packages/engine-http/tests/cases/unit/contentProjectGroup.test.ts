import { expect, test } from 'bun:test'
import { createContentControllerHarness } from '../../contentControllerHarness.js'

test.each(['acme', undefined])('a content request executes under its project group (%s)', async projectGroupSlug => {
	const harness = createContentControllerHarness('graphql-js', { projectGroupSlug })
	try {
		await harness.request('mutation { marker }')
	} finally {
		await harness.close()
	}

	expect(harness.executionProjectGroups()).toStrictEqual([projectGroupSlug])
})
