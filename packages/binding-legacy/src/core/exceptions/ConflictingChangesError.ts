import { BindingError } from '@contember/binding-common'
import type { StateNode } from '../state/index.js'

/** The tree contains changes that contradict each other, so persisting it would silently drop some of them. */
export class ConflictingChangesError extends BindingError {
	public constructor(message: string, public readonly state: StateNode) {
		super(message)
	}
}
