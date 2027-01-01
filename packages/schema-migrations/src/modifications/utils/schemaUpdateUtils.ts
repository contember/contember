import { Acl, Model, Schema, Writable } from '@contember/schema'
import { SchemaUpdateError } from '../exceptions.js'
import { isDefined } from '../../utils/isDefined.js'
import { isInverseRelation, isOwningRelation, isRelation, PredicateDefinitionProcessor } from '@contember/schema-utils'
import { VERSION_ACL_PATCH, VERSION_REMOVE_RELATION_INVERSE_SIDE } from '../ModificationVersions.js'

export type SchemaUpdater = (args: { schema: Schema }) => Schema
export type ModelUpdater = (args: { schema: Schema; model: Model.Schema }) => Model.Schema
export type EntityUpdater = (args: { schema: Schema; model: Model.Schema; entity: Model.Entity }) => Model.Entity
export type FieldUpdater<In extends Model.AnyField, Out extends Model.AnyField> = (args: {
	schema: Schema
	model: Model.Schema
	entity: Model.Entity
	field: In
}) => Out | undefined
export type AclUpdater = (args: { schema: Schema; acl: Acl.Schema }) => Acl.Schema
export type AclRoleUpdater = (args: {
	schema: Schema
	acl: Acl.Schema
	role: Acl.RolePermissions
}) => Acl.RolePermissions
export type AclPermissionsUpdater = (args: {
	schema: Schema
	acl: Acl.Schema
	role: Acl.RolePermissions
	entities: Acl.Permissions
}) => Acl.Permissions

export type AclEntityPermissionsUpdater = (args: {
	schema: Schema
	acl: Acl.Schema
	role: Acl.RolePermissions
	entities: Acl.Permissions
	entityName: string
	entityPermissions: Acl.EntityPermissions
}) => Acl.EntityPermissions

export type EntityAclEveryPredicatesUpdater = (args: {
	schema: Schema
	acl: Acl.Schema
	role: Acl.RolePermissions
	entities: Acl.Permissions
	entityName: string
	entityPermissions: Acl.EntityPermissions
	predicate: Acl.PredicateDefinition
}) => Acl.PredicateDefinition

export const updateSchema = (...schemaUpdater: (SchemaUpdater | undefined)[]): SchemaUpdater => args =>
	schemaUpdater.filter(isDefined).reduce((schema, updater) => updater({ ...args, schema }), args.schema)

export const updateAcl = (updater: AclUpdater): SchemaUpdater => args => ({
	...args.schema,
	acl: updater({ schema: args.schema, acl: args.schema.acl }),
})

export const updateAclEveryRole = (...updater: AclRoleUpdater[]): AclUpdater => args => ({
	...args.acl,
	roles: Object.fromEntries(
		updater.reduce(
			(acc, updater) => acc.map(([name, role]) => [name, updater({ ...args, role })]),
			Object.entries(args.acl.roles),
		),
	),
})

export const updateAclEntities = (updater: AclPermissionsUpdater): AclRoleUpdater => args => ({
	...args.role,
	entities: updater({ ...args, entities: args.role.entities }),
})

export const updateAclEveryEntity = (...updater: AclEntityPermissionsUpdater[]): AclRoleUpdater => args => ({
	...args.role,
	entities: Object.fromEntries(
		updater.reduce(
			(acc, updater) =>
				acc.map(([entity, entityPermissions]) => [
					entity,
					updater({
						...args,
						entities: args.role.entities,
						entityName: entity,
						entityPermissions,
					}),
				]),
			Object.entries(args.role.entities),
		),
	),
})

type EntityAclFieldPermissionsUpdater = (
	fieldPermissions: Acl.FieldPermissions,
	entityName: string,
	operation: Acl.Operation,
) => Acl.FieldPermissions
export const updateAclFieldPermissions =
	(updater: EntityAclFieldPermissionsUpdater): AclEntityPermissionsUpdater => ({ entityPermissions, entityName }) => {
		const source = entityPermissions.operations
		const updateFields = (value: Acl.FieldPermissions, operation: Acl.Operation) => updater(value, entityName, operation)
		// Carry every key over untouched by default, then rewrite the ones holding field names. An
		// operation key that is not handled here must survive rather than disappear - the previous
		// allow-list shape silently dropped `refreshMaterializedView` on every field rename.
		const operations: Writable<Acl.EntityOperations> = { ...source }
		if (source.create !== undefined) {
			operations.create = updateFields(source.create, Acl.Operation.create)
		}
		if (source.update !== undefined) {
			operations.update = updateFields(source.update, Acl.Operation.update)
		}
		if (source.updateExceptLink !== undefined) {
			operations.updateExceptLink = updateFields(source.updateExceptLink, Acl.Operation.update)
		}
		if (source.read !== undefined) {
			operations.read = updateFields(source.read, Acl.Operation.read)
		}
		if (source.through !== undefined) {
			const through: Writable<Acl.ThroughOperations> = { ...source.through }
			if (source.through.create !== undefined) {
				through.create = updateFields(source.through.create, Acl.Operation.create)
			}
			if (source.through.update !== undefined) {
				through.update = updateFields(source.through.update, Acl.Operation.update)
			}
			if (source.through.updateExceptLink !== undefined) {
				through.updateExceptLink = updateFields(source.through.updateExceptLink, Acl.Operation.update)
			}
			if (source.through.read !== undefined) {
				through.read = updateFields(source.through.read, Acl.Operation.read)
			}
			operations.through = through
		}

		return {
			...entityPermissions,
			operations,
		}
	}

export const updateAclEveryPredicate = (updater: EntityAclEveryPredicatesUpdater): AclEntityPermissionsUpdater => args => {
	return {
		...args.entityPermissions,
		predicates: Object.fromEntries(
			Object.entries(args.entityPermissions.predicates).map(([name, predicate]) => [
				name,
				updater({
					...args,
					predicate,
				}),
			]),
		),
	}
}

export const updateModel = (...modelUpdate: (ModelUpdater | undefined)[]): SchemaUpdater => args => ({
	...args.schema,
	model: modelUpdate
		.filter((it): it is ModelUpdater => it !== undefined)
		.reduce((model, updater) => updater({ ...args, model }), args.schema.model),
})

export const updateEntity = (name: string, entityUpdate: EntityUpdater): ModelUpdater => args => {
	if (!args.model.entities[name]) {
		throw new SchemaUpdateError(`Entity ${name} not found`)
	}
	return {
		...args.model,
		entities: {
			...args.model.entities,
			[name]: entityUpdate({ ...args, entity: args.model.entities[name] }),
		},
	}
}

export const updateEveryEntity = (entityUpdate: EntityUpdater): ModelUpdater => args => ({
	...args.model,
	entities: Object.fromEntries(
		Object.entries(args.model.entities).map(([name, entity]) => [name, entityUpdate({ ...args, entity })]),
	),
})

export const updateField =
	<In extends Model.AnyField = Model.AnyField, Out extends Model.AnyField = In>(name: string, fieldUpdater: FieldUpdater<In, Out>): EntityUpdater =>
	args => {
		const { [name]: field, ...otherFields } = args.entity.fields
		if (!args.entity.fields[name]) {
			throw new SchemaUpdateError(`Field ${args.entity.name}::${name} not found`)
		}
		const updatedField = fieldUpdater({ ...args, field: args.entity.fields[name] as In })

		return {
			...args.entity,
			fields: {
				...otherFields,
				...(updatedField ? { [name]: updatedField } : {}),
			},
		}
	}

export const updateEveryField = (fieldUpdater: FieldUpdater<Model.AnyField, Model.AnyField>): EntityUpdater => args => ({
	...args.entity,
	fields: Object.fromEntries(
		Object.entries(args.entity.fields)
			.map(([name, field]) => {
				const updatedField = fieldUpdater({ ...args, field })
				if (!updatedField) {
					return undefined
				}
				return [name, updatedField]
			})
			.filter(isDefined),
	),
})

export const addField = (field: Model.AnyField): EntityUpdater => args => {
	return {
		...args.entity,
		fields: {
			...args.entity.fields,
			[field.name]: field,
		},
	}
}

export const removeField = (entityName: string, fieldName: string, version: number): SchemaUpdater => {
	return ({ schema }) => {
		const entity = schema.model.entities[entityName]
		const field = entity.fields[fieldName]
		return updateSchema(
			version >= VERSION_ACL_PATCH
				? updateAcl(
					updateAclEveryRole(
						updateAclEveryEntity(
							updateAclFieldPermissions((permissions, entityName) => {
								if (entityName !== entity.name) {
									return permissions
								}
								const { [fieldName]: field, ...other } = permissions
								return {
									...other,
								}
							}),
							updateAclEveryPredicate(({ predicate, entityName }) => {
								const processor = new PredicateDefinitionProcessor(schema.model)
								return processor.process(schema.model.entities[entityName], predicate, {
									handleColumn: ctx => ctx.entity.name === entity.name && ctx.column.name === field.name ? undefined : ctx.value,
									handleRelation: ctx => ctx.entity.name === entity.name && ctx.relation.name === field.name ? undefined : ctx.value,
								})
							}),
						),
					),
				)
				: undefined,
			isRelation(field)
				&& isOwningRelation(field)
				&& field.inversedBy
				&& version >= VERSION_REMOVE_RELATION_INVERSE_SIDE
				? removeField(field.target, field.inversedBy, version)
				: undefined,
			updateModel(
				updateEntity(entity.name, ({ entity }) => {
					const { [field.name]: removed, ...fields } = entity.fields
					const indexes = entity.indexes.filter(index => !index.fields.includes(field.name))
					const unique = entity.unique.filter(index => !index.fields.includes(field.name))
					return {
						...entity,
						fields,
						indexes,
						unique,
					}
				}),
				isRelation(field) && isInverseRelation(field)
					? updateEntity(
						field.target,
						updateField<Model.AnyOwningRelation>(field.ownedBy, ({ field: { inversedBy, ...field } }) => field),
					)
					: undefined,
			),
		)({ schema })
	}
}
