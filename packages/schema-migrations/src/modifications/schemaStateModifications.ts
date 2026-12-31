import { Schema } from '@contember/schema'
import { Migration } from '../Migration.js'
import { patchAclSchemaModification, updateAclSchemaModification } from './acl/index.js'
import { createTriggerModification, patchTriggerModification, removeTriggerModification, updateTriggerModification } from './actions/index.js'
import { createTargetModification } from './actions/CreateTargetModification.js'
import { removeTargetModification } from './actions/RemoveTargetModification.js'
import { updateTargetModification } from './actions/UpdateTargetModification.js'
import { updateSettingsModification } from './settings/index.js'
import { patchValidationSchemaModification, updateValidationSchemaModification } from './validation/index.js'

export type SchemaStatePart = Exclude<keyof Schema, 'model'>

const schemaStateModifications = new Map<string, SchemaStatePart>([
	[updateAclSchemaModification.id, 'acl'],
	[patchAclSchemaModification.id, 'acl'],
	[updateValidationSchemaModification.id, 'validation'],
	[patchValidationSchemaModification.id, 'validation'],
	[createTriggerModification.id, 'actions'],
	[updateTriggerModification.id, 'actions'],
	[patchTriggerModification.id, 'actions'],
	[removeTriggerModification.id, 'actions'],
	[createTargetModification.id, 'actions'],
	[updateTargetModification.id, 'actions'],
	[removeTargetModification.id, 'actions'],
	[updateSettingsModification.id, 'settings'],
])

/** The part of the schema state that overrides the modification, if any. */
export const getSchemaStatePart = ({ modification }: Migration.Modification): SchemaStatePart | undefined =>
	schemaStateModifications.get(modification)

/** Whether the modification changes only ACL, validation, actions or settings, which a schema state overrides. None of them has SQL. */
export const isSchemaStateModification = ({ modification }: Migration.Modification): boolean => schemaStateModifications.has(modification)
