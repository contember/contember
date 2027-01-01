use super::filter::Filter;
use super::split::split;
use crate::Error;
use crate::rights::Operation;
use crate::schema::{ColumnId, Direction, EntityId, Field, Model, Order, RelationId, RelationKind, Scalar};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

/// A query as the engine reads it from GraphQL: an operation, its arguments, and fields with their aliases.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
	operation: OperationInput,
	entity: String,
	#[serde(default)]
	args: Arguments,
	#[serde(default)]
	total: bool,
	/// Of `rows`.
	ids: Option<Vec<Value>>,
	fields: Option<Vec<FieldInput>>,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum OperationInput {
	List,
	Get,
	/// `total` asks for the number of all rows, `fields` for the rows of the page.
	Page,
	Count,
	/// What an earlier statement left for later (`split`): rows it came to over relations, by their `ids`. Never an operation of a client.
	Rows,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Arguments {
	by: Option<Value>,
	filter: Option<Value>,
	order_by: Option<Vec<Value>>,
	limit: Option<u32>,
	offset: Option<u32>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct FieldInput {
	pub name: String,
	alias: Option<String>,
	#[serde(default)]
	args: Arguments,
	/// On a relation: a page of it, with the number of all rows if this is true.
	pub page: Option<bool>,
	pub fields: Option<Vec<FieldInput>>,
	/// Only ids are read here, the fields by this one of the later queries.
	#[serde(skip)]
	pub later: Option<usize>,
}

impl FieldInput {
	pub fn of(name: &str) -> Self {
		Self { name: name.into(), alias: None, args: Arguments::default(), page: None, fields: None, later: None }
	}
}

pub enum Query {
	List(List),
	Page(EntityId, Page),
	Count(EntityId, Option<Filter>),
	/// Rows a relation leads to.
	Rows(EntityId, Filter, Vec<Selected>),
}

pub struct List {
	pub entity: EntityId,
	pub filter: Option<Filter>,
	pub order: Vec<Key>,
	pub limit: Option<Scalar>,
	pub offset: Option<Scalar>,
	pub fields: Vec<Selected>,
}

pub struct Page {
	/// The rows the total counts.
	pub total: Option<Option<Filter>>,
	pub rows: Option<List>,
}

pub enum Key {
	Field(Order),
	Random,
	/// An order that looks random and is the same for the same seed.
	Seeded(Scalar),
}

pub struct Selected {
	pub alias: String,
	pub what: Selection,
}

pub enum Selection {
	Column(ColumnId),
	/// The one related row, if the filter lets it through. Of a list, the row a unique key picks.
	One(RelationId, Option<Filter>, Vec<Selected>),
	Many(RelationId, List),
	Page(RelationId, Page),
	/// The ids of one or many related rows, whose fields are read by the later query of this number.
	Later(usize, Box<Selection>),
	/// What the role may do with fields of the row: for each its flags, nothing for the primary key.
	Meta(Vec<(String, Option<Vec<Flag>>)>),
}

pub struct Flag {
	pub alias: String,
	pub operation: Operation,
	pub field: Field,
}

impl Query {
	/// The query, and what is left out of it for later queries because it would ask for more than `largest` relations at once.
	/// `comes_once` tells whether an id names one row of an entity for this role.
	pub fn parse(model: &Model, input: &Value, largest: usize, comes_once: &dyn Fn(EntityId) -> bool) -> Result<(Self, Vec<String>), Error> {
		let Input { operation, entity, args, total, ids, mut fields } = Input::deserialize(input).map_err(|e| Error::Query(e.to_string()))?;
		let entity = model.find(&entity).ok_or_else(|| Error::Query(format!("{entity} does not exist")))?;
		if total && operation != OperationInput::Page {
			return Err(Error::Query("`total` belongs to `page`".into()));
		}
		if ids.is_some() != (operation == OperationInput::Rows) {
			return Err(Error::Query("`ids` belong to `rows`".into()));
		}
		let later = fields.as_deref_mut().map(|it| split(model, entity, it, largest, comes_once)).unwrap_or_default();
		let query = match operation {
			OperationInput::List => Self::List(List::parse(model, entity, None, args, fields.unwrap_or_default()).map_err(Error::Query)?),
			OperationInput::Get => {
				let mut args = args;
				let by = args.by.take().ok_or_else(|| Error::Query("`get` has to have `by`".into()))?;
				let args = Arguments { filter: args.only_filter().map_err(Error::Query)?, ..Arguments::default() };
				let mut list = List::parse(model, entity, None, args, fields.unwrap_or_default()).map_err(Error::Query)?;
				list.filter = Filter::and(parse_unique(model, entity, &by, None).map_err(Error::Query)?, list.filter);
				Self::List(list)
			}
			OperationInput::Page => Self::Page(entity, Page::parse(model, entity, None, args, total, fields).map_err(Error::Query)?),
			OperationInput::Count => Self::Count(entity, args.only_filter().and_then(|it| parse_filter(model, entity, it)).map_err(Error::Query)?),
			OperationInput::Rows => {
				args.refuse().map_err(Error::Query)?;
				let ids = Filter::of_ids(model, entity, &ids.unwrap_or_default()).map_err(Error::Query)?;
				Self::Rows(entity, ids, parse_fields(model, entity, fields.unwrap_or_default()).map_err(Error::Query)?)
			}
		};
		Ok((query, later))
	}
}

impl Arguments {
	/// One row has no order and no page.
	fn only_filter(self) -> Result<Option<Value>, String> {
		match self {
			Self { by: None, order_by: None, limit: None, offset: None, filter } => Ok(filter),
			_ => Err("only a filter is allowed here".into()),
		}
	}

	fn refuse(&self) -> Result<(), String> {
		match self {
			Self { by: None, order_by: None, limit: None, offset: None, filter: None } => Ok(()),
			_ => Err("no arguments are allowed here".into()),
		}
	}
}

fn parse_filter(model: &Model, entity: EntityId, filter: Option<Value>) -> Result<Option<Filter>, String> {
	filter.map_or(Ok(None), |it| Filter::parse(model, entity, &it))
}

/// `{ id: 1 }` means `{ id: { eq: 1 } }`, also over relations. The fields have to fit one row at most, `parent` among them if the row is one of its list.
fn parse_unique(model: &Model, entity: EntityId, by: &Value, parent: Option<RelationId>) -> Result<Option<Filter>, String> {
	fn expand(model: &Model, entity: EntityId, by: &Value, parent: Option<RelationId>) -> Result<Value, String> {
		let name = &model.entity(entity).name;
		let object = by.as_object().ok_or("`by` has to be an object")?;
		let mut fields: Vec<Field> = parent.map(Field::Relation).into_iter().collect();
		let mut filter = Map::new();
		for (key, value) in object.iter().filter(|(_, value)| !value.is_null()) {
			let field = model.entity(entity).field(key).ok_or_else(|| format!("{name}.{key} does not exist"))?;
			let value = match field {
				Field::Column(_) => json!({ "eq": value }),
				Field::Relation(relation) => expand(model, model.relation(entity, relation).target, value, None)?,
			};
			fields.push(field);
			filter.insert(key.clone(), value);
		}
		if !model.entity(entity).is_unique_by(&fields) {
			return Err(format!("{by} is not unique for {name}"));
		}
		Ok(Value::Object(filter))
	}
	Filter::parse(model, entity, &expand(model, entity, by, parent)?)
}

impl List {
	/// `order` is the one of the relation, for a client that asks for none.
	fn parse(model: &Model, entity: EntityId, order: Option<&[Order]>, args: Arguments, fields: Vec<FieldInput>) -> Result<Self, String> {
		if args.by.is_some() {
			return Err("`by` picks one row, not a list".into());
		}
		Ok(Self {
			entity,
			filter: parse_filter(model, entity, args.filter)?,
			order: Key::parse_all(model, entity, order, &args.order_by.unwrap_or_default())?,
			limit: args.limit.map(Scalar::count),
			offset: args.offset.map(Scalar::count),
			fields: parse_fields(model, entity, fields)?,
		})
	}
}

impl Page {
	fn parse(
		model: &Model,
		entity: EntityId,
		order: Option<&[Order]>,
		args: Arguments,
		total: bool,
		fields: Option<Vec<FieldInput>>,
	) -> Result<Self, String> {
		let total = if total { Some(parse_filter(model, entity, args.filter.clone())?) } else { None };
		Ok(Self { total, rows: fields.map(|it| List::parse(model, entity, order, args, it)).transpose()? })
	}
}

fn parse_fields(model: &Model, entity: EntityId, fields: Vec<FieldInput>) -> Result<Vec<Selected>, String> {
	fields.into_iter().map(|it| Selected::parse(model, entity, it)).collect()
}

impl Key {
	fn parse_all(model: &Model, entity: EntityId, of_relation: Option<&[Order]>, input: &[Value]) -> Result<Vec<Self>, String> {
		let mut keys = vec![];
		for it in input {
			keys.extend(Self::parse(model, entity, it)?);
		}
		if keys.is_empty() {
			keys.extend(of_relation.unwrap_or(&model.entity(entity).order).iter().cloned().map(Self::Field));
		}
		// rows that are equal so far have to come in some order, the same on every page
		if !keys.iter().any(|it| matches!(it, Self::Field(it) if it.is_by_primary())) {
			keys.push(Self::Field(Order::primary()));
		}
		Ok(keys)
	}

	fn parse(model: &Model, entity: EntityId, input: &Value) -> Result<Option<Self>, String> {
		let (mut value, mut path) = (input, vec![]);
		loop {
			let mut keys = value.as_object().into_iter().flatten();
			let (Some((name, next)), None) = (keys.next(), keys.next()) else { return Err("an order has to have one field".into()) };
			match (name.as_str(), next) {
				// the same over a relation: no row of it is asked for
				("_random", Value::Null | Value::Bool(false)) | ("_randomSeeded", Value::Null) => return Ok(None),
				("_random", Value::Bool(true)) => return Ok(Some(Self::Random)),
				("_randomSeeded", seed) => return Ok(Some(Self::Seeded(crate::schema::Kind::Int.parse(seed)?))),
				_ => path.push(name.as_str()),
			}
			if next.is_string() {
				let direction = Direction::deserialize(next).map_err(|e| format!("{name}: {e}"))?;
				return Order::over(model, entity, path, direction).map(|it| Some(Self::Field(it)));
			}
			value = next;
		}
	}
}

impl Selected {
	fn parse(model: &Model, entity: EntityId, input: FieldInput) -> Result<Self, String> {
		let FieldInput { name, alias, args, page, fields, later } = input;
		let of = model.entity(entity);
		if !matches!(of.field(&name), Some(Field::Relation(_))) {
			args.refuse().map_err(|e| format!("{}.{name}: {e}", of.name))?;
		}
		let what = match (of.field(&name), fields) {
			(None, Some(fields)) if name == "_meta" => {
				Selection::Meta(fields.into_iter().map(|it| parse_flags(model, entity, it)).collect::<Result<_, _>>()?)
			}
			(None, _) => return Err(format!("{}.{name} does not exist", of.name)),
			(Some(Field::Column(column)), None) if page.is_none() => Selection::Column(column),
			(Some(Field::Relation(relation)), fields) => {
				let related = Self::parse_relation(model, entity, relation, args, page, fields).map_err(|e| format!("{}.{name}: {e}", of.name))?;
				match later {
					Some(at) => Selection::Later(at, Box::new(related)),
					None => related,
				}
			}
			(Some(Field::Column(_)), _) => return Err(format!("{}.{name} has no fields", of.name)),
		};
		Ok(Self { alias: alias.unwrap_or(name), what })
	}

	fn parse_relation(
		model: &Model,
		entity: EntityId,
		relation: RelationId,
		mut args: Arguments,
		page: Option<bool>,
		fields: Option<Vec<FieldInput>>,
	) -> Result<Selection, String> {
		let it = model.relation(entity, relation);
		let order = it.order.as_deref();
		if let Some(total) = page {
			return if it.is_many() {
				Ok(Selection::Page(relation, Page::parse(model, it.target, order, args, total, fields)?))
			} else {
				Err("one row has no pages".into())
			};
		}
		let fields = fields.ok_or("a relation has to have fields")?;
		match (it.kind, args.by.take()) {
			(RelationKind::OneHasMany, Some(by)) => {
				let owner = it.owned_by.ok_or("the list has no owner")?;
				let by = parse_unique(model, it.target, &by, Some(owner))?;
				let filter = parse_filter(model, it.target, args.only_filter()?)?;
				Ok(Selection::One(relation, Filter::and(by, filter), parse_fields(model, it.target, fields)?))
			}
			(_, Some(_)) => Err("`by` picks a row of a one-to-many relation".into()),
			(_, None) if it.is_many() => Ok(Selection::Many(relation, List::parse(model, it.target, order, args, fields)?)),
			(_, None) => Ok(Selection::One(relation, parse_filter(model, it.target, args.only_filter()?)?, parse_fields(model, it.target, fields)?)),
		}
	}
}

fn parse_flags(model: &Model, entity: EntityId, input: FieldInput) -> Result<(String, Option<Vec<Flag>>), String> {
	let FieldInput { name, alias, args, fields, .. } = input;
	args.refuse()?;
	let field = model.entity(entity).field(&name).ok_or_else(|| format!("{}.{name} does not exist", model.entity(entity).name))?;
	let flag = |it: FieldInput| {
		it.args.refuse()?;
		let operation = match it.name.as_str() {
			"readable" => Operation::Read,
			"updatable" => Operation::Update,
			_ => return Err(format!("{name}: no such flag as {}", it.name)),
		};
		Ok(Flag { alias: it.alias.unwrap_or(it.name), operation, field })
	};
	let flags = fields.unwrap_or_default().into_iter().map(flag).collect::<Result<Vec<_>, String>>()?;
	Ok((alias.unwrap_or(name), (field != Field::Column(ColumnId::PRIMARY)).then_some(flags)))
}
