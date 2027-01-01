use crate::logic::{Connective, Empty, Logic, Test, object, parse_tests};
use crate::rights::{Hint, Source, Statement};
use crate::schema::{ColumnId, EntityId, Field, Model, RelationId, RelationKind};
use crate::sql::{Sql, sql};
use serde_json::Value;

/// The user's filter. Says nothing about rights and cannot be joined with a rule.
pub struct Filter(Logic<Condition>);

enum Condition {
	/// Everything the filter asks of one column is one test: when the role may not read the value it does not hold, whatever is inside.
	Column(ColumnId, Logic<Test>),
	Has(RelationId, Box<Filter>),
}

impl Filter {
	/// `None`: it asks for nothing.
	pub fn parse(model: &Model, entity: EntityId, input: &Value) -> Result<Option<Self>, String> {
		Ok(parse(model, entity, input)?.map(Self))
	}

	pub fn of_ids(model: &Model, entity: EntityId, ids: &[Value]) -> Result<Self, String> {
		let ty = model.column(entity, ColumnId::PRIMARY).ty;
		let ids = ids.iter().map(|it| ty.kind.parse(it)).collect::<Result<_, _>>()?;
		Ok(Self(Logic::Leaf(Condition::Column(ColumnId::PRIMARY, Logic::Leaf(Test::In(ids))))))
	}

	pub fn and(first: Option<Self>, second: Option<Self>) -> Option<Self> {
		match (first, second) {
			(Some(first), Some(second)) => Some(Self(Logic::And(vec![first.0, second.0]))),
			(first, second) => first.or(second),
		}
	}

	pub fn compile(&self, model: &Model, statement: &mut Statement, source: Source) -> Sql {
		self.compile_part(model, statement, source, false)
	}

	fn compile_part(&self, model: &Model, statement: &mut Statement, source: Source, below_not: bool) -> Sql {
		self.0.compile(below_not, &mut |condition, below_not| match condition {
			Condition::Column(column, tests) => {
				let value = statement.column(source, *column);
				let ty = model.column(statement.entity(source), *column).ty;
				let result = tests.compile(false, &mut |test, _| test.compile(value.clone(), ty));
				// without a `not` around it, unknown and false both drop the row
				match statement.readable(source, *column).filter(|_| below_not) {
					Some(readable) => sql!["coalesce(", result, ", nullif(", readable, ", true))"],
					None => result,
				}
			}
			Condition::Has(relation, item) if model.relation(statement.entity(source), *relation).is_many() => {
				let related = statement.related(source, *relation, item.hints());
				let condition = item.compile(model, statement, related.source);
				sql!["exists (select 1 from ", related.from, " where ", related.on, " and ", condition, ")"]
			}
			Condition::Has(relation, item) => {
				let target = statement.one(source, *relation);
				item.compile_part(model, statement, target, below_not)
			}
		})
	}

	/// Tests without which no row passes. Nothing below an `or`, a `not` or a relation is one, and neither is a test for NULL.
	pub fn hints(&self) -> Vec<Hint<'_>> {
		fn of_column<'q>(column: ColumnId, tests: &'q Logic<Test>, into: &mut Vec<Hint<'q>>) {
			match tests {
				Logic::And(items) => items.iter().for_each(|it| of_column(column, it, into)),
				Logic::Leaf(test) if test.is_searchable() => into.push(Hint { column, test }),
				_ => {}
			}
		}
		fn collect<'q>(filter: &'q Logic<Condition>, into: &mut Vec<Hint<'q>>) {
			match filter {
				Logic::And(items) => items.iter().for_each(|it| collect(it, into)),
				Logic::Leaf(Condition::Column(column, tests)) => of_column(*column, tests, into),
				_ => {}
			}
		}
		let mut result = vec![];
		collect(&self.0, &mut result);
		result
	}
}

/// The value of a condition where there is no row. A list has its own word for that, see `Logic::on_list`.
fn on_null(model: &Model, entity: EntityId, condition: &Condition) -> Option<bool> {
	match condition {
		Condition::Column(_, tests) => tests.evaluate(&Test::on_null),
		Condition::Has(relation, item) => {
			let relation = model.relation(entity, *relation);
			if relation.is_many() { Some(false) } else { item.0.evaluate(&|it| on_null(model, relation.target, it)) }
		}
	}
}

fn parse(model: &Model, entity: EntityId, input: &Value) -> Result<Option<Logic<Condition>>, String> {
	let mut items = vec![];
	for (key, value) in object(input)?.iter().filter(|(_, value)| !value.is_null()) {
		if let Some(it) = Connective::of(key) {
			items.extend(it.parse(value, false, Empty::Skipped, &mut |it, _| parse(model, entity, it))?);
			continue;
		}
		let fail = |e: String| format!("{}.{key}: {e}", model.entity(entity).name);
		items.extend(match model.entity(entity).field(key).ok_or_else(|| fail("does not exist".into()))? {
			Field::Column(column) => {
				let tests = parse_tests(value, model.column(entity, column).ty, Empty::Skipped).map_err(fail)?;
				tests.map(|it| if it == Logic::Const(false) { Logic::Const(false) } else { Logic::Leaf(Condition::Column(column, it)) })
			}
			Field::Relation(relation) => {
				let it = model.relation(entity, relation);
				let has = |item| Logic::Leaf(Condition::Has(relation, Box::new(Filter(item))));
				match parse(model, it.target, value)? {
					// an empty condition on a list still asks for one row at least
					Some(Logic::Const(false)) => Some(Logic::Const(false)),
					None if it.is_many() => Some(has(Logic::Const(true))),
					Some(item) if it.kind == RelationKind::OneHasMany => {
						let is_null = |it: &Condition| matches!(it, Condition::Column(_, tests) if tests.has(&|it| matches!(it, Test::IsNull)));
						Some(Logic::on_list(item, &is_null, &|leaf| on_null(model, it.target, leaf), has))
					}
					item => item.map(has),
				}
			}
		});
	}
	Logic::all(items, Empty::Skipped)
}
