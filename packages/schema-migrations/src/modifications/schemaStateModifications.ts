import { Migration } from '../Migration.js'
import { patchAclSchemaModification, updateAclSchemaModification } from './acl/index.js'
import { createTriggerModification, patchTriggerModification, removeTriggerModification, updateTriggerModification } from './actions/index.js'
import { createTargetModification } from './actions/CreateTargetModification.js'
import { removeTargetModification } from './actions/RemoveTargetModification.js'
import { updateTargetModification } from './actions/UpdateTargetModification.js'
import { updateSettingsModification } from './settings/index.js'
import { patchValidationSchemaModification, updateValidationSchemaModification } from './validation/index.js'

const schemaStateModifications = new Set<string>([
	updateAclSchemaModification.id,
	patchAclSchemaModification.id,
	updateValidationSchemaModification.id,
	patchValidationSchemaModification.id,
	createTriggerModification.id,
	updateTriggerModification.id,
	patchTriggerModification.id,
	removeTriggerModification.id,
	createTargetModification.id,
	updateTargetModification.id,
	removeTargetModification.id,
	updateSettingsModification.id,
])

/** Whether the modification changes only ACL, validation, actions or settings, which a schema state overrides. None of them has SQL. */
export const isSchemaStateModification = ({ modification }: Migration.Modification): boolean => schemaStateModifications.has(modification)
