import { MutationNoResultError, MutationResultList } from '../../Result.js'

/** Runs after the update of the row itself, so a role that may not write the relation gets the same refusal with a hidden row as without any. */
export const refuseHiddenRow = async (): Promise<MutationResultList> => [new MutationNoResultError([])]
