//! One logic of `and`, `or`, `not` and NULL. The leaf says what it is about: a rule and a filter have different ones, so they cannot be parts of
//! one expression.
use crate::schema::{ColumnType, Kind, Scalar};
use crate::sql::{Sql, sql};
use serde_json::{Map, Value};
use std::sync::Arc;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Logic<L> {
	Const(bool),
	And(Vec<Logic<L>>),
	Or(Vec<Logic<L>>),
	Not(Box<Logic<L>>),
	Leaf(L),
}

/// A test of one column. PostgreSQL may run it on a row the role does not see, so none of them may fail on a stored value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Test {
	IsNull,
	/// The same in its older spelling, which finds no row by what is not in its list (`Logic::on_list`).
	Null,
	/// Shared: the ids of a user stand in many rules, and the same list compares by its address.
	In(Arc<[Scalar]>),
	Compare(Comparison, Scalar),
	Like {
		pattern: Scalar,
		is_case_sensitive: bool,
	},
	/// Similar to the text as a whole, by trigrams.
	Similar(Scalar),
	/// Some words in it are similar to the text.
	WordSimilar(Scalar),
	/// A list with this item, or a JSON that contains this one.
	Includes(Scalar),
	/// An empty list has no length, not a zero one.
	Length(Comparison, Scalar),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Comparison {
	Eq,
	Lt,
	Lte,
	Gt,
	Gte,
}

/// What an empty condition means: in a filter it is as if it was not written, a rule must not have one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Empty {
	Skipped,
	Refused,
}

impl<L> Logic<L> {
	pub fn not(item: Self) -> Self {
		Self::Not(Box::new(item))
	}

	/// All of the parts, which is what an object with several keys means. `None`: it says nothing.
	pub fn all(mut items: Vec<Self>, empty: Empty) -> Result<Option<Self>, String> {
		match items.len() {
			0 if empty == Empty::Refused => Err("empty condition in a rule".into()),
			0 => Ok(None),
			1 => Ok(Some(items.remove(0))),
			_ => Ok(Some(Self::And(items))),
		}
	}

	pub fn map<M>(self, leaf: &mut impl FnMut(L) -> Logic<M>) -> Logic<M> {
		match self {
			Self::Const(value) => Logic::Const(value),
			Self::And(items) => Logic::And(items.into_iter().map(|it| it.map(leaf)).collect()),
			Self::Or(items) => Logic::Or(items.into_iter().map(|it| it.map(leaf)).collect()),
			Self::Not(item) => Logic::not(item.map(leaf)),
			Self::Leaf(it) => leaf(it),
		}
	}

	/// The value when each leaf has the one `leaf` gives, `None` for unknown.
	pub fn evaluate(&self, leaf: &dyn Fn(&L) -> Option<bool>) -> Option<bool> {
		// one item of this value decides, whatever the others are
		let decided = |items: &[Self], by: bool| {
			let values: Vec<_> = items.iter().map(|it| it.evaluate(leaf)).collect();
			if values.contains(&Some(by)) {
				Some(by)
			} else if values.contains(&None) {
				None
			} else {
				Some(!by)
			}
		};
		match self {
			Self::Const(value) => Some(*value),
			Self::And(items) => decided(items, false),
			Self::Or(items) => decided(items, true),
			Self::Not(item) => item.evaluate(leaf).map(|it| !it),
			Self::Leaf(it) => leaf(it),
		}
	}

	/// Whatever its leaves are.
	fn is_never(&self) -> bool {
		self.evaluate(&|_| None) == Some(false)
	}

	pub fn has(&self, leaf: &dyn Fn(&L) -> bool) -> bool {
		match self {
			Self::Const(_) => false,
			Self::And(items) | Self::Or(items) => items.iter().any(|it| it.has(leaf)),
			Self::Not(item) => item.has(leaf),
			Self::Leaf(it) => leaf(it),
		}
	}

	/// A condition on a one-to-many relation. When it asks somewhere for NULL in a column, a row without related ones satisfies it like a row whose
	/// only related one has NULL everywhere: `comments: { id: { isNull: true } }` finds what has no comments. `has` makes a condition on the relation.
	pub fn on_list(item: Self, is_null: &dyn Fn(&L) -> bool, on_null: &dyn Fn(&L) -> Option<bool>, has: impl Fn(Self) -> Self) -> Self {
		if !item.has(is_null) || item.evaluate(on_null) != Some(true) {
			return has(item);
		}
		Self::Or(vec![has(item), Self::not(has(Self::Const(true)))])
	}

	/// `leaf` is also told whether it stands below a `not`.
	pub fn compile(&self, below_not: bool, leaf: &mut dyn FnMut(&L, bool) -> Sql) -> Sql {
		match self {
			Self::Const(value) => sql![if *value { "true" } else { "false" }],
			Self::And(items) if items.is_empty() => sql!["true"],
			Self::Or(items) if items.is_empty() => sql!["false"],
			Self::And(items) => sql!["(", Sql::join(items.iter().map(|it| it.compile(below_not, leaf)), " and "), ")"],
			Self::Or(items) => sql!["(", Sql::join(items.iter().map(|it| it.compile(below_not, leaf)), " or "), ")"],
			Self::Not(item) => sql!["(not ", item.compile(true, leaf), ")"],
			Self::Leaf(it) => leaf(it, below_not),
		}
	}
}

impl Test {
	pub fn compile(&self, column: Sql, ty: ColumnType) -> Sql {
		let ColumnType { kind, is_list } = ty;
		match self {
			Self::IsNull | Self::Null => sql!["(", column, " is null)"],
			Self::In(values) => sql!["(", column, " = any(", Sql::list(values), "))"],
			Self::Compare(comparison, value) => sql!["(", column, comparison.operator(), Sql::value(value.clone()), ")"],
			Self::Like { pattern, is_case_sensitive } => {
				let operator = if *is_case_sensitive { " like " } else { " ilike " };
				sql!["(", column, operator, Sql::value(pattern.clone()), ")"]
			}
			Self::Similar(text) => sql!["(", column, " % ", Sql::value(text.clone()), ")"],
			Self::WordSimilar(text) => sql!["(", Sql::value(text.clone()), " <% ", column, ")"],
			Self::Includes(item) if is_list => {
				// a list of an enum has a type of its own, which no operator takes
				let cast = if kind == Kind::Enum { "::text[]" } else { "" };
				sql!["(", column, cast, " @> ", Sql::list(std::slice::from_ref(item)), ")"]
			}
			Self::Includes(item) => sql!["(", column, " @> ", Sql::value(item.clone()), ")"],
			Self::Length(comparison, length) => {
				sql!["(array_length(", column, ", 1)", comparison.operator(), Sql::value(length.clone()), ")"]
			}
		}
	}

	/// Its result on NULL, `None` for unknown.
	pub fn on_null(&self) -> Option<bool> {
		match self {
			Self::IsNull | Self::Null => Some(true),
			_ => None,
		}
	}

	/// One that an index can answer.
	pub fn is_searchable(&self) -> bool {
		!matches!(self, Self::IsNull | Self::Null | Self::Length(..))
	}
}

impl Comparison {
	fn operator(self) -> &'static str {
		match self {
			Self::Eq => " = ",
			Self::Lt => " < ",
			Self::Lte => " <= ",
			Self::Gt => " > ",
			Self::Gte => " >= ",
		}
	}
}

pub fn object(value: &Value) -> Result<&Map<String, Value>, String> {
	value.as_object().ok_or_else(|| "object expected".into())
}

pub fn list(value: &Value) -> Result<&[Value], String> {
	value.as_array().map(Vec::as_slice).ok_or_else(|| "list expected".into())
}

type Parsed<L> = Result<Option<Logic<L>>, String>;
type Parse<'p, L> = dyn FnMut(&Value, bool) -> Parsed<L> + 'p;

pub enum Connective {
	And,
	Or,
	Not,
}

impl Connective {
	pub fn of(key: &str) -> Option<Self> {
		match key {
			"and" => Some(Self::And),
			"or" => Some(Self::Or),
			"not" => Some(Self::Not),
			_ => None,
		}
	}

	/// They read the same around a whole condition and around the tests of one column. `below_not`: below an odd number of `not`.
	pub fn parse<L>(self, value: &Value, below_not: bool, empty: Empty, parse: &mut Parse<L>) -> Parsed<L> {
		if matches!(self, Self::Not) {
			return Ok(parse(value, !below_not)?.map(Logic::not));
		}
		let (mut items, mut given) = (vec![], 0);
		for it in list(value)?.iter().filter(|it| empty == Empty::Refused || !it.is_null()) {
			items.extend(parse(it, below_not)?);
			given += 1;
		}
		// the engine leaves out what never holds first, so an empty condition is all that is left of such an `or`
		if matches!(self, Self::Or) && items.len() < given && items.iter().all(Logic::is_never) {
			return Ok(None);
		}
		if items.is_empty() {
			return if empty == Empty::Refused { Err("empty \"and\" or \"or\" in a rule".into()) } else { Ok(None) };
		}
		Ok(Some(if matches!(self, Self::And) { Logic::And(items) } else { Logic::Or(items) }))
	}
}

/// The one test an object puts on a column of this type.
pub fn parse_tests(value: &Value, ty: ColumnType, empty: Empty) -> Parsed<Test> {
	if empty == Empty::Skipped && value.is_null() {
		return Ok(None);
	}
	let mut entries = object(value)?.iter().filter(|(_, operand)| !operand.is_null());
	let (key, operand) = match (entries.next(), entries.next()) {
		(Some(only), None) => only,
		(None, _) if empty == Empty::Refused => return Err("empty condition in a rule".into()),
		(None, _) => return Ok(None),
		(Some(_), Some(_)) => return Err("only one operator is allowed, more are put together by \"and\" or \"or\"".into()),
	};
	if let Some(it) = Connective::of(key) {
		return it.parse(operand, false, empty, &mut |it, _| parse_tests(it, ty, empty));
	}
	parse_test(key, operand, ty).map_err(|e| format!("{key}: {e}")).map(Some)
}

fn parse_test(key: &str, operand: &Value, ty: ColumnType) -> Result<Logic<Test>, String> {
	let ColumnType { kind, is_list } = ty;
	let (is_comparable, is_text) = (!is_list && !matches!(kind, Kind::Json | Kind::Other), !is_list && kind.is_text());
	let scalar = || kind.parse(operand);
	let scalars = || list(operand)?.iter().map(|it| kind.parse(it)).collect::<Result<Arc<[_]>, _>>();
	let text = || Kind::Text.parse(operand);
	let compare = |comparison| Ok::<_, String>(Test::Compare(comparison, scalar()?));
	let like =
		|before, after, is_case_sensitive| Ok::<_, String>(Test::Like { pattern: Scalar::pattern(before, &text()?, after), is_case_sensitive });
	let length = |comparison| Ok::<_, String>(Test::Length(comparison, Kind::Int.parse(operand)?));
	let (test, is_negated) = match key {
		"isNull" => (Test::IsNull, !operand.as_bool().ok_or("true or false expected")?),
		"null" => (Test::Null, !operand.as_bool().ok_or("true or false expected")?),
		"always" => return Ok(Logic::Const(true)),
		"never" => return Ok(Logic::Const(false)),
		"eq" if is_comparable => (compare(Comparison::Eq)?, false),
		"notEq" if is_comparable => (compare(Comparison::Eq)?, true),
		"lt" if is_comparable => (compare(Comparison::Lt)?, false),
		"lte" if is_comparable => (compare(Comparison::Lte)?, false),
		"gt" if is_comparable => (compare(Comparison::Gt)?, false),
		"gte" if is_comparable => (compare(Comparison::Gte)?, false),
		"in" | "notIn" if is_comparable && list(operand)?.is_empty() => return Ok(Logic::Const(key == "notIn")),
		"in" if is_comparable => (Test::In(scalars()?), false),
		"notIn" if is_comparable => (Test::In(scalars()?), true),
		"contains" if is_text => (like("%", "%", true)?, false),
		"startsWith" if is_text => (like("", "%", true)?, false),
		"endsWith" if is_text => (like("%", "", true)?, false),
		"containsCI" if is_text => (like("%", "%", false)?, false),
		"startsWithCI" if is_text => (like("", "%", false)?, false),
		"endsWithCI" if is_text => (like("%", "", false)?, false),
		"similar" if is_text => (Test::Similar(text()?), false),
		"wordSimilar" if is_text => (Test::WordSimilar(text()?), false),
		"includes" if (is_list && kind != Kind::Other) || (!is_list && kind == Kind::Json) => (Test::Includes(scalar()?), false),
		"minLength" if is_list => (length(Comparison::Gte)?, false),
		"maxLength" if is_list => (length(Comparison::Lte)?, false),
		_ => return Err("no such operator for this type".into()),
	};
	let test = Logic::Leaf(test);
	Ok(if is_negated { Logic::not(test) } else { test })
}
