use super::known::Known;
use super::raw::Raw;
use crate::logic::{Connective, Empty, Logic, Test, object, parse_tests};
use crate::schema::{ColumnId, ColumnType, EntityId, Field, Model, Relation, RelationId, RelationKind};
use crate::sql::Sql;
use serde_json::{Map, Value};
use std::cell::RefCell;
use std::rc::Rc;

pub(super) type Expression = Logic<Leaf>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Leaf {
	Column(ColumnId, Test),
	/// The one related row satisfies it, or at least one of the many does.
	Has(RelationId, Box<Expression>),
}

/// A rule as written in the schema, checked, with variables still open.
pub(super) struct Template(Logic<TemplateLeaf>);

#[derive(Debug, Clone)]
enum TemplateLeaf {
	Column(ColumnId, Test),
	Variable {
		entity: EntityId,
		column: ColumnId,
		name: String,
		/// Below an odd number of `not`, which is what decides the narrowest answer.
		below_not: bool,
	},
	Has {
		entity: EntityId,
		relation: RelationId,
		item: Box<Logic<TemplateLeaf>>,
	},
}

/// The value of a condition where there is no row. A list has its own word for that, see `Logic::on_list`.
fn on_null(model: &Model, entity: EntityId, leaf: &Leaf) -> Option<bool> {
	match leaf {
		Leaf::Column(_, test) => test.on_null(),
		Leaf::Has(relation, item) => {
			let relation = model.relation(entity, *relation);
			if relation.is_many() { Some(false) } else { item.evaluate(&|it| on_null(model, relation.target, it)) }
		}
	}
}

/// A rule is not a filter: it does not give its expression away, it only compiles itself over a raw table, and nobody outside `rights` has one.
/// Whatever is not certainly true is "no".
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Rule(Rc<Expression>);

/// Values of the user's variables. Each is read once for a type, so that its uses share one list of ids and compare at once.
pub(super) struct Variables {
	values: Map<String, Value>,
	read: RefCell<Vec<(String, ColumnType, Bound)>>,
}
/// The condition of a variable, `None` if it has no usable value.
type Bound = Option<Logic<Test>>;

impl Variables {
	pub fn new(values: Map<String, Value>) -> Self {
		Self { values, read: RefCell::default() }
	}
	pub fn get(&self, name: &str, ty: ColumnType) -> Bound {
		if let Some((.., known)) = self.read.borrow().iter().find(|it| it.0 == name && it.1 == ty) {
			return known.clone();
		}
		let tests = self.values.get(name).and_then(|it| parse_tests(it, ty, Empty::Skipped).ok().flatten());
		self.read.borrow_mut().push((name.into(), ty, tests.clone()));
		tests
	}
}

/// The condition a variable of this name stands for in a column of this type.
type Variable<'v> = dyn Fn(&str, ColumnType) -> Bound + 'v;

impl Template {
	pub fn parse(model: &Model, entity: EntityId, input: &Value) -> Result<Self, String> {
		parse(model, entity, input, false).map(Self)
	}

	pub fn bind(&self, model: &Model, variable: &Variable) -> Rule {
		Rule(Rc::new(bind(self.0.clone(), model, variable)))
	}
}

fn bind(expression: Logic<TemplateLeaf>, model: &Model, variable: &Variable) -> Expression {
	expression.map(&mut |leaf| match leaf {
		TemplateLeaf::Column(column, test) => Logic::Leaf(Leaf::Column(column, test)),
		TemplateLeaf::Has { entity, relation, item } => {
			let (item, has) = (bind(*item, model, variable), |item| Logic::Leaf(Leaf::Has(relation, Box::new(item))));
			let Relation { kind, target, .. } = model.relation(entity, relation);
			if *kind != RelationKind::OneHasMany {
				return has(item);
			}
			Logic::on_list(item, &|it| matches!(it, Leaf::Column(_, Test::IsNull)), &|it| on_null(model, *target, it), has)
		}
		TemplateLeaf::Variable { entity, column, name, below_not } => variable(&name, model.column(entity, column).ty)
			.map_or(Logic::Const(below_not), |tests| tests.map(&mut |test| Logic::Leaf(Leaf::Column(column, test)))),
	})
}

fn parse(model: &Model, entity: EntityId, input: &Value, below_not: bool) -> Result<Logic<TemplateLeaf>, String> {
	let items = object(input)?
		.iter()
		.map(|(key, value)| {
			if let Some(it) = Connective::of(key) {
				let parse = &mut |it: &Value, below_not| parse(model, entity, it, below_not).map(Some);
				return it.parse(value, below_not, Empty::Refused, parse)?.ok_or_else(empty);
			}
			match model.entity(entity).field(key) {
				Some(Field::Column(column)) => parse_column(model, entity, column, value, below_not),
				Some(Field::Relation(relation)) => {
					let target = model.relation(entity, relation).target;
					// a bare string on a relation is a variable with ids of the target
					let item = if value.is_string() {
						parse_column(model, target, ColumnId::PRIMARY, value, below_not)?
					} else {
						parse(model, target, value, below_not)?
					};
					Ok(Logic::Leaf(TemplateLeaf::Has { entity, relation, item: Box::new(item) }))
				}
				None => Err(format!("{}.{key} does not exist", model.entity(entity).name)),
			}
		})
		.collect::<Result<Vec<_>, String>>()?;
	Logic::all(items, Empty::Refused)?.ok_or_else(empty)
}

fn empty() -> String {
	"empty condition in a rule".into()
}

fn parse_column(model: &Model, entity: EntityId, column: ColumnId, value: &Value, below_not: bool) -> Result<Logic<TemplateLeaf>, String> {
	if let Some(name) = value.as_str() {
		return Ok(Logic::Leaf(TemplateLeaf::Variable { entity, column, name: name.into(), below_not }));
	}
	let tests = parse_tests(value, model.column(entity, column).ty, Empty::Refused)?.ok_or_else(empty)?;
	Ok(tests.map(&mut |test| Logic::Leaf(TemplateLeaf::Column(column, test))))
}

impl Rule {
	pub fn fixed(value: bool) -> Self {
		Self(Rc::new(Logic::Const(value)))
	}
	pub fn is_always(&self) -> bool {
		matches!(*self.0, Logic::Const(true))
	}
	pub fn is_never(&self) -> bool {
		matches!(*self.0, Logic::Const(false))
	}

	/// Grants only add up. `A or (A and B)` is `A`: a narrower grant adds nothing to a wider one.
	pub fn or(rules: impl IntoIterator<Item = Self>) -> Self {
		let mut unique: Vec<Self> = vec![];
		for rule in rules {
			if rule.is_always() {
				return rule;
			}
			if !rule.is_never() && !unique.contains(&rule) {
				unique.push(rule);
			}
		}
		let parts: Vec<Vec<&Expression>> = unique.iter().map(|it| conjuncts(&it.0)).collect();
		// certain only if one rule is the other with more conditions next to it, a different spelling means "do not know"
		let covers = |own: &[&Expression], narrower: &[&Expression]| own.len() < narrower.len() && own.iter().all(|it| narrower.contains(it));
		let mut wider = unique.iter().zip(&parts).filter(|(_, it)| !parts.iter().any(|other| covers(other, it))).map(|(rule, _)| rule);
		match (wider.next(), wider.next()) {
			(None, _) => Self::fixed(false),
			(Some(only), None) => only.clone(),
			(Some(first), Some(second)) => Self(Rc::new(Logic::Or([first, second].into_iter().chain(wider).map(|it| (*it.0).clone()).collect()))),
		}
	}

	/// The same rule for a row about which something is already certain.
	pub fn under(&self, known: &Known) -> Self {
		if matches!(*self.0, Logic::Const(_)) { self.clone() } else { Self(Rc::new(known.simplify(&self.0))) }
	}
	/// What is certain once this rule is enforced on a row.
	pub fn enforced_on(&self, known: Known) -> Known {
		known.and(&self.0)
	}
	pub fn compile(&self, raw: &mut Raw) -> Sql {
		raw.compile_root(&self.0)
	}
	pub fn asks_a_view(&self, model: &Model, entity: EntityId) -> bool {
		asks_a_view(model, entity, &self.0)
	}
}

/// Whether it goes over a to-one relation to a view. A view may have more rows for one, and then the condition speaks only about some of them.
pub(super) fn asks_a_view(model: &Model, entity: EntityId, expression: &Expression) -> bool {
	expression.has(&|it| match it {
		Leaf::Column(..) => false,
		Leaf::Has(relation, item) => {
			let relation = model.relation(entity, *relation);
			(!relation.is_many() && model.entity(relation.target).is_view) || asks_a_view(model, relation.target, item)
		}
	})
}

/// Parts that all have to hold, each once.
pub(super) fn conjuncts(expression: &Expression) -> Vec<&Expression> {
	fn collect<'e>(expression: &'e Expression, into: &mut Vec<&'e Expression>) {
		match expression {
			Logic::And(items) => items.iter().for_each(|it| collect(it, into)),
			_ if into.contains(&expression) => {}
			_ => into.push(expression),
		}
	}
	let mut result = vec![];
	collect(expression, &mut result);
	result
}
