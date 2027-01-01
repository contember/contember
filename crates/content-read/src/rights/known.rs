//! What a statement already enforces on the way to a row, and what that lets a rule leave out.
//!
//! Leaving out happens only inside a rule and only for what is TRUE on that very row, so it is safe below any `not` and `or`.
use super::rule::{Expression, Leaf, asks_a_view, conjuncts};
use crate::logic::Logic;
use crate::schema::{EntityId, Model, RelationId};
use std::rc::Rc;

/// How a row was reached from the row before it.
#[derive(Debug, Clone, Copy)]
pub(super) struct Step {
	/// To-one: a condition on this relation of the row before speaks about exactly this row.
	pub to_one: Option<RelationId>,
	pub back: Option<Back>,
}

/// The relation of this row that leads back.
#[derive(Debug, Clone, Copy)]
pub(super) enum Back {
	/// To exactly the row before.
	ToOne(RelationId),
	/// The row before is one of its rows.
	ToMany(RelationId),
}

/// Conditions that are TRUE, not just "not false", on one row of a table, whatever the role sees of it.
#[derive(Debug, Clone, Default)]
pub(super) struct Known {
	expressions: Vec<Expression>,
	before: Option<(Rc<Known>, Step)>,
}

impl Known {
	/// The same row, and one more rule that the statement enforces on it.
	pub fn and(mut self, expression: &Expression) -> Self {
		self.expressions.extend(conjuncts(expression).into_iter().filter(|it| !matches!(it, Logic::Const(_))).cloned());
		self
	}

	/// Without what is known only about some row of a view: the next condition on the same relation may hold on another one.
	pub fn about_one_row(mut self, model: &Model, entity: EntityId) -> Self {
		self.expressions.retain(|it| !asks_a_view(model, entity, it));
		self
	}

	/// The next row. Only conditions on the very link that was followed carry over; one on a list speaks about some row, not this one.
	pub fn next(self, step: Step) -> Self {
		let carried = self.expressions.iter().filter_map(|it| match it {
			Logic::Leaf(Leaf::Has(relation, item)) if Some(*relation) == step.to_one => Some(conjuncts(item)),
			_ => None,
		});
		let expressions = carried.flatten().cloned().collect();
		Self { expressions, before: Some((Rc::new(self), step)) }
	}

	/// An expression with the same value on this row, unknown included.
	pub fn simplify(&self, expression: &Expression) -> Expression {
		if self.expressions.contains(expression) {
			return Logic::Const(true);
		}
		match expression {
			Logic::Const(_) => expression.clone(),
			Logic::And(items) => combine(items.iter().map(|it| self.simplify(it)), true),
			Logic::Or(items) if self.has_one_of(items) => Logic::Const(true),
			Logic::Or(items) => combine(self.merged(items).iter().map(|it| self.simplify(it)), false),
			Logic::Not(item) => match self.simplify(item) {
				Logic::Const(value) => Logic::Const(!value),
				item => Logic::not(item),
			},
			Logic::Leaf(Leaf::Column(..)) => expression.clone(),
			Logic::Leaf(Leaf::Has(relation, item)) => self.simplify_has(*relation, item),
		}
	}

	fn simplify_has(&self, relation: RelationId, item: &Expression) -> Expression {
		let back = self.before.as_ref().and_then(|(known, step)| step.back.map(|back| (known, back)));
		let same_row = match back {
			// the row before is a witness. About the other rows nothing is known, so an undecided condition stays as it was
			Some((before, Back::ToMany(it))) if it == relation && before.simplify(item) == Logic::Const(true) => return Logic::Const(true),
			Some((before, Back::ToOne(it))) if it == relation => Some(before),
			_ => None,
		};
		let item = same_row.map_or_else(|| Self::default().simplify(item), |it| it.simplify(item));
		match item {
			// a condition that is always false needs no row
			Logic::Const(false) => item,
			// one that is always true still needs one, unless it is the row we came from
			Logic::Const(true) if same_row.is_some() => item,
			_ => Logic::Leaf(Leaf::Has(relation, Box::new(item))),
		}
	}

	/// `A or B` is known, so `A or B or C` holds.
	fn has_one_of(&self, items: &[Expression]) -> bool {
		self.expressions.iter().any(|it| matches!(it, Logic::Or(known) if known.iter().all(|it| items.contains(it))))
	}

	/// Rules of several roles: `post: A or post: B` is `post: (A or B)`, because there is one post.
	fn merged(&self, items: &[Expression]) -> Vec<Expression> {
		let Some((_, Step { back: Some(Back::ToOne(back)), .. })) = &self.before else { return items.to_vec() };
		let (mut same, mut rest) = (vec![], vec![]);
		for it in items {
			match it {
				Logic::Leaf(Leaf::Has(relation, item)) if relation == back => same.push((**item).clone()),
				_ => rest.push(it.clone()),
			}
		}
		if same.len() < 2 {
			return items.to_vec();
		}
		rest.insert(0, Logic::Leaf(Leaf::Has(*back, Box::new(Logic::Or(same)))));
		rest
	}
}

/// `and` (`neutral` is true) or `or` of simplified items, each once.
fn combine(items: impl Iterator<Item = Expression>, neutral: bool) -> Expression {
	let mut rest: Vec<Expression> = vec![];
	for it in items {
		match it {
			Logic::Const(value) if value == neutral => {}
			Logic::Const(_) => return it,
			_ if rest.contains(&it) => {}
			_ => rest.push(it),
		}
	}
	match rest.len() {
		0 => Logic::Const(neutral),
		1 => rest.remove(0),
		_ if neutral => Logic::And(rest),
		_ => Logic::Or(rest),
	}
}
