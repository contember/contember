import { Input } from '@contember/schema'

/**
 * Finds a row over its relation to a row the mutation has already reached. `input` is the part the request has sent: an
 * error names only that, because the role may not know the id of the reached row.
 */
export class RelatedRowWhere {
	public constructor(
		public readonly where: Input.UniqueWhere,
		public readonly input: Input.UniqueWhere,
	) {}
}
