import { describe, test } from 'bun:test'
import { InputValidation as v, SchemaDefinition as d } from '@contember/schema-definition'
import { execute, failedTransaction, SqlQuery } from '../../../../src/test.js'
import { GQL } from '../../../../src/tags.js'
import { createSchema } from './utils.js'

export class Event {
	name = d.stringColumn().unique()
	startsAt = d.dateTimeColumn().unique()
	startDate = d.dateColumn()
	withContact = d.boolColumn()

	// dprint-ignore
	@(v.when(v.rules.on('withContact', v.rules.equals(true))).assertNotEmpty('Contact is required'))
	contact = d.stringColumn()
}

const schema = createSchema({ Event })

// Each case runs on graphql-js and graphql-json, which must answer with the same bytes.
const run = (query: string, executes: SqlQuery[], expected: object) =>
	execute({ schema: schema.model, validation: schema.validation, query, executes, return: expected })

const blankFilterMessage = 'Invalid value of field "startsAt" in operator "eq": DateTime value must not be empty'

const invalidDataInput = {
	ok: false,
	errorMessage: `Execution has failed:\nunknown field: InvalidDataInput (${blankFilterMessage})`,
	errors: [{ type: 'InvalidDataInput', message: blankFilterMessage }],
}

const validationGql = 'ok errorMessage validation { valid errors { path { ... on _FieldPathFragment { field } } message { text } } }'

describe('blank DateTime and Date values', () => {
	test('a query filter is refused naming the field', () =>
		run(GQL`query { listEvent(filter: { startsAt: { eq: "" } }) { id } }`, [], {
			data: null,
			errors: [{ message: blankFilterMessage }],
		}))

	test('create input is a validation error on each field', () =>
		run(GQL`mutation { createEvent(data: { startsAt: "", startDate: "  " }) { ${validationGql} } }`, failedTransaction([]), {
			data: {
				createEvent: {
					ok: false,
					errorMessage: 'Validation has failed:\nstartsAt: DateTime value must not be empty\nstartDate: Date value must not be empty',
					validation: {
						valid: false,
						errors: [
							{ path: [{ field: 'startsAt' }], message: { text: 'DateTime value must not be empty' } },
							{ path: [{ field: 'startDate' }], message: { text: 'Date value must not be empty' } },
						],
					},
				},
			},
		}))

	test('update input is a validation error on the field', () =>
		run(GQL`mutation { updateEvent(by: { name: "foo" }, data: { startsAt: "" }) { ${validationGql} } }`, failedTransaction([]), {
			data: {
				updateEvent: {
					ok: false,
					errorMessage: 'Validation has failed:\nstartsAt: DateTime value must not be empty',
					validation: {
						valid: false,
						errors: [{ path: [{ field: 'startsAt' }], message: { text: 'DateTime value must not be empty' } }],
					},
				},
			},
		}))

	// The reads below run outside the per-mutation error handling; the transaction reports them in data.
	test('a delete selecting its result node reports InvalidDataInput', () =>
		run(GQL`mutation { deleteEvent(by: { startsAt: "" }) { ok errorMessage errors { type message } node { id } } }`, failedTransaction([]), {
			data: { deleteEvent: { ...invalidDataInput, node: null } },
		}))

	test('a transaction names the mutation whose read failed', () =>
		run(
			GQL`mutation { transaction { ok errorMessage errors { type message paths { ... on _FieldPathFragment { field } } } removed: deleteEvent(by: { startsAt: "" }) { ok errorMessage errors { type message } node { id } } } }`,
			failedTransaction([]),
			{
				data: {
					transaction: {
						ok: false,
						errorMessage: `Execution has failed:\nremoved: InvalidDataInput (${blankFilterMessage})`,
						errors: [{ type: 'InvalidDataInput', message: blankFilterMessage, paths: [[{ field: 'removed' }]] }],
						removed: { ...invalidDataInput, node: null },
					},
				},
			},
		))

	test('a transaction query reports InvalidDataInput', () =>
		run(
			GQL`mutation { transaction { ok errorMessage errors { type message } query { listEvent(filter: { startsAt: { eq: "" } }) { id } } } }`,
			failedTransaction([]),
			{ data: { transaction: { ...invalidDataInput, query: null } } },
		))

	test('a validation read of an update reports InvalidDataInput', () =>
		run(
			GQL`mutation { updateEvent(by: { startsAt: "" }, data: { withContact: true }) { ok errorMessage errors { type message } } }`,
			failedTransaction([]),
			{
				data: { updateEvent: invalidDataInput },
			},
		))
})
