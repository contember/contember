import { Schema } from '@contember/schema'
import { ValidationError, ValidationErrorCode } from './errors.js'
import { AclValidator } from './AclValidator.js'
import { ModelValidator } from './ModelValidator.js'
import { ValidationValidator } from './ValidationValidator.js'
import { ActionsValidator } from './ActionsValidator.js'

export interface SchemaValidatorSkippedErrors {
	readonly code: ValidationErrorCode
	readonly skipUntil?: string
	readonly path?: string
}

export class SchemaValidator {
	public static validate(schema: Schema, skippedErrors: SchemaValidatorSkippedErrors[] = []): ValidationError[] {
		const modelValidator = new ModelValidator(schema.model)
		const modelErrors = modelValidator.validate()

		const aclValidator = new AclValidator(schema.model)
		const aclErrors = aclValidator.validate(schema.acl)

		const validationValidator = new ValidationValidator(schema.model)
		const validationErrors = validationValidator.validate(schema.validation)

		const actionsValidator = new ActionsValidator(schema.model)
		const actionsErrors = actionsValidator.validate(schema.actions)

		const allErrors = [...aclErrors, ...modelErrors, ...validationErrors, ...actionsErrors]
		return SchemaValidator.filterSkipped(allErrors, skippedErrors)
	}

	/** Only the model, for a caller that replaces the other parts before the schema is saved. */
	public static validateModel(model: Schema['model'], skippedErrors: SchemaValidatorSkippedErrors[] = []): ValidationError[] {
		return SchemaValidator.filterSkipped(new ModelValidator(model).validate(), skippedErrors)
	}

	/** Drops the errors a migration's `skippedErrors` declares, matched by code and, when given, by path. */
	private static filterSkipped(errors: ValidationError[], skippedErrors: readonly SchemaValidatorSkippedErrors[]): ValidationError[] {
		if (skippedErrors.length === 0) {
			return errors
		}
		return errors.filter(
			err =>
				!skippedErrors.some(
					rule =>
						err.code === rule.code
						&& (!rule.path || err.path.join('.') === rule.path),
				),
		)
	}
}
