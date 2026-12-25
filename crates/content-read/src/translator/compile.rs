use super::filter::Filter;
use super::query::{Key, List, Page, Query, Selected, Selection};
use crate::Error;
use crate::rights::{Related, Source, Statement};
use crate::schema::input::{self, ContentSettings};
use crate::schema::{ColumnId, ColumnType, Direction, EntityId, Kind, Model, Scalar};
use crate::sql::{Sql, sql};
use serde::Serialize;

#[derive(Debug, Serialize)]
pub struct Translated {
	pub sql: String,
	/// In the text form of PostgreSQL; their types are in the statement.
	pub parameters: Vec<String>,
	pub shape: Shape,
	/// Queries for `FieldShape::Later`. Each still needs its `ids`; one without any has nothing to ask.
	pub later: Vec<String>,
}

/// How to read the only column of a row. Aliases of the client are only here, never in the statement.
///
/// A row is a JSON array with a value for each of its fields, in their order. PostgreSQL makes no array of more than 100 values at once, so a row
/// of more fields is an array of arrays of 100.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Shape {
	Count,
	Row(Vec<Field>),
	/// One row for the whole answer.
	Page(PageShape),
	/// The id of a row and the row, in no order.
	Rows(Vec<Field>),
}

/// An array of the number of all rows and the rows of the page. What was not asked for is null.
#[derive(Debug, Serialize)]
pub struct PageShape {
	pub total: bool,
	pub rows: Option<Vec<Field>>,
}

/// A row or null, or a list of rows, each with its id only. The rest comes from the later query of this number, matched by the id.
/// A row it does not bring was deleted between the two statements.
#[derive(Debug, Serialize)]
pub struct LaterShape {
	pub query: usize,
	pub many: bool,
}

#[derive(Debug, Serialize)]
pub struct Field {
	pub alias: String,
	#[serde(flatten)]
	pub value: FieldShape,
}

/// Dates and times are left to the host where the schema does not set their form, because then it is the one of JavaScript.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FieldShape {
	Value,
	DateTime,
	Date,
	/// The id of a row of a view. A row without one gets a random one.
	ViewId,
	/// A row or null.
	One(Vec<Field>),
	/// A list of rows.
	Many(Vec<Field>),
	Page(PageShape),
	Later(LaterShape),
	/// Always there.
	Object(Vec<Field>),
}

/// The form of dates and times in an answer.
#[derive(Debug, Clone, Copy)]
pub struct Formats {
	pub date: DateFormat,
	pub date_time: DateTimeFormat,
}
#[derive(Debug, Clone, Copy)]
pub enum DateFormat {
	Host,
	Text,
}
#[derive(Debug, Clone, Copy)]
pub enum DateTimeFormat {
	Host,
	Text,
	Iso8601,
}

impl Formats {
	pub fn of(settings: &ContentSettings) -> Self {
		let date_time = match (settings.full_date_time_response, settings.date_time_response_format) {
			(false, _) => DateTimeFormat::Host,
			(true, input::DateTimeFormat::Legacy) => DateTimeFormat::Text,
			(true, input::DateTimeFormat::Iso8601) => DateTimeFormat::Iso8601,
		};
		Self { date: if settings.short_date_response { DateFormat::Text } else { DateFormat::Host }, date_time }
	}
}

pub fn translate(model: &Model, formats: Formats, mut statement: Statement, (query, later): (&Query, Vec<String>)) -> Result<Translated, Error> {
	let mut compiler = Compiler { model, formats, statement: &mut statement };
	let (sql, shape) = match query {
		Query::List(list) => {
			let source = compiler.root(list.entity, list.filter.as_ref());
			let from = compiler.statement.from(source);
			let (rows, shape) = compiler.rows(source, from, None, list)?;
			(rows, Shape::Row(shape))
		}
		Query::Page(entity, page) => {
			let (page, shape) = compiler.page(page, &mut |compiler, filter| {
				let source = compiler.root(*entity, filter);
				(source, compiler.statement.from(source), None)
			})?;
			(sql!["select ", page, " as r"], Shape::Page(shape))
		}
		Query::Count(entity, filter) => {
			let source = compiler.root(*entity, filter.as_ref());
			let from = compiler.statement.from(source);
			(sql!["select ", compiler.count(source, from, None, filter.as_ref()), " as r"], Shape::Count)
		}
		Query::Rows(entity, ids, fields) => {
			let source = compiler.statement.reached(*entity, ids.hints());
			let from = compiler.statement.from(source);
			let condition = compiler.condition(source, None, Some(ids));
			let id = compiler.statement.column(source, ColumnId::PRIMARY);
			let (row, shape) = compiler.row(source, fields)?;
			(sql!["select json_build_array(", id, ", ", row, ") as r from ", from, condition], Shape::Rows(shape))
		}
	};
	let (sql, parameters) = statement.finish(sql);
	Ok(Translated { sql, parameters, shape, later })
}

struct Compiler<'c, 'a> {
	model: &'c Model,
	formats: Formats,
	statement: &'c mut Statement<'a>,
}

/// Rows to read for the filter: their source, where from, and the condition that links them to a row above.
type Rows = (Source, Sql, Option<Sql>);

impl Compiler<'_, '_> {
	fn root(&mut self, entity: EntityId, filter: Option<&Filter>) -> Source {
		self.statement.root(entity, filter.map(Filter::hints).unwrap_or_default())
	}

	fn condition(&mut self, source: Source, link: Option<Sql>, filter: Option<&Filter>) -> Sql {
		match (link, filter.map(|it| it.compile(self.model, self.statement, source))) {
			(None, None) => Sql::default(),
			(Some(link), Some(filter)) => sql![" where ", link, " and ", filter],
			(link, filter) => sql![" where ", link, filter],
		}
	}

	fn count(&mut self, source: Source, from: Sql, link: Option<Sql>, filter: Option<&Filter>) -> Sql {
		sql!["(select count(*)::int from ", from, self.condition(source, link, filter), ")"]
	}

	fn page(&mut self, page: &Page, open: &mut dyn FnMut(&mut Self, Option<&Filter>) -> Rows) -> Result<(Sql, PageShape), Error> {
		let total = page.total.as_ref().map(|filter| {
			let (source, from, link) = open(self, filter.as_ref());
			self.count(source, from, link, filter.as_ref())
		});
		let rows = page.rows.as_ref().map(|list| {
			let (source, from, link) = open(self, list.filter.as_ref());
			self.rows(source, from, link, list)
		});
		let (rows, shape) = rows.transpose()?.unzip();
		let rows = rows.map(|it| sql!["array(", it, ")"]);
		let is_total = total.is_some();
		let null = || sql!["null"];
		Ok((sql!["json_build_array(", total.unwrap_or_else(null), ", ", rows.unwrap_or_else(null), ")"], PageShape { total: is_total, rows: shape }))
	}

	/// Picks the rows first and reads what the client selected only for them. The page keeps the alias and the columns of its source.
	fn rows(&mut self, source: Source, from: Sql, link: Option<Sql>, list: &List) -> Result<(Sql, Vec<Field>), Error> {
		let condition = self.condition(source, link, list.filter.as_ref());
		let keys: Vec<Sql> = list.order.iter().map(|it| self.key(source, it)).collect();
		let count = |word: &'static str, value: &Option<Scalar>| value.as_ref().map(|it| sql![word, Sql::typed(it.clone(), Kind::BigInt)]);
		let (limit, offset) = (count(" limit ", &list.limit), count(" offset ", &list.offset));
		let alias = self.statement.alias(source);
		let (row, shape) = self.row(source, &list.fields)?;
		let page = sql!["select ", alias.clone(), ".* from ", from, condition, " order by ", Sql::join(keys, ", "), limit, offset];
		Ok((sql!["select ", row, " as r from (", page, ") ", alias], shape))
	}

	fn key(&mut self, source: Source, key: &Key) -> Sql {
		match key {
			Key::Field(order) => {
				let at = order.path.iter().fold(source, |at, hop| self.statement.one(at, *hop));
				let direction = match order.direction {
					Direction::Asc => "",
					Direction::Desc => " desc",
					Direction::AscNullsFirst => " nulls first",
					Direction::DescNullsLast => " desc nulls last",
				};
				sql![self.statement.column(at, order.column), direction]
			}
			Key::Random => sql!["random()"],
			Key::Seeded(seed) => {
				let id = self.statement.column(source, ColumnId::PRIMARY);
				let id = if self.model.entity(self.statement.entity(source)).is_view {
					// without an id, a row is known by what the query reads of it
					sql!["coalesce(", id, "::text, ", self.statement.alias(source), "::text)"]
				} else {
					sql![id, "::text"]
				};
				sql!["md5(", id, " || ", Sql::typed(seed.clone(), Kind::Int), "::text)"]
			}
		}
	}

	fn row(&mut self, source: Source, fields: &[Selected]) -> Result<(Sql, Vec<Field>), Error> {
		let (mut values, mut shape) = (vec![], vec![]);
		for Selected { alias, what } in fields {
			let (value, field) = self.selected(source, what)?;
			values.push(value);
			shape.push(Field { alias: alias.clone(), value: field });
		}
		Ok((array(values), shape))
	}

	fn selected(&mut self, source: Source, what: &Selection) -> Result<(Sql, FieldShape), Error> {
		let related = |compiler: &mut Self, relation, filter: Option<&Filter>| -> Rows {
			let Related { source, from, on } = compiler.statement.related(source, relation, filter.map(Filter::hints).unwrap_or_default());
			(source, from, Some(on))
		};
		Ok(match what {
			Selection::Column(column) => self.value(source, *column)?,
			Selection::One(relation, filter, fields) => {
				let (source, from, link) = related(self, *relation, filter.as_ref());
				let condition = self.condition(source, link, filter.as_ref());
				let (row, shape) = self.row(source, fields)?;
				// a view may have more rows where a table has one
				(sql!["(select ", row, " from ", from, condition, " limit 1)"], FieldShape::One(shape))
			}
			Selection::Many(relation, list) => {
				let (source, from, link) = related(self, *relation, list.filter.as_ref());
				let (rows, shape) = self.rows(source, from, link, list)?;
				(sql!["array(", rows, ")"], FieldShape::Many(shape))
			}
			Selection::Page(relation, page) => {
				let (page, shape) = self.page(page, &mut |compiler, filter| related(compiler, *relation, filter))?;
				(page, FieldShape::Page(shape))
			}
			Selection::Later(query, related) => {
				let (ids, shape) = self.selected(source, related)?;
				(ids, FieldShape::Later(LaterShape { query: *query, many: matches!(shape, FieldShape::Many(_)) }))
			}
			// the engine has nothing to say about a primary key alone
			Selection::Meta(fields) if fields.iter().all(|(_, flags)| flags.is_none()) => (sql!["null"], FieldShape::Value),
			Selection::Meta(fields) => {
				let (mut values, mut shape) = (vec![], vec![]);
				for (alias, flags) in fields {
					let (value, field) = match flags {
						None => (sql!["null"], FieldShape::Value),
						Some(flags) => {
							let values = flags.iter().map(|it| self.statement.is_allowed(source, it.operation, it.field)).collect();
							let shape = flags.iter().map(|it| Field { alias: it.alias.clone(), value: FieldShape::Value }).collect();
							(array(values), FieldShape::Object(shape))
						}
					};
					values.push(value);
					shape.push(Field { alias: alias.clone(), value: field });
				}
				(array(values), FieldShape::Object(shape))
			}
		})
	}

	fn value(&mut self, source: Source, column: ColumnId) -> Result<(Sql, FieldShape), Error> {
		let entity = self.model.entity(self.statement.entity(source));
		let ColumnType { kind, is_list } = self.model.column(self.statement.entity(source), column).ty;
		if entity.is_view && column == ColumnId::PRIMARY && kind == Kind::Uuid {
			let id = self.statement.view_id(source).ok_or_else(|| Error::Query(format!("the id of {} cannot be made here", entity.name)))?;
			return Ok((id, FieldShape::ViewId));
		}
		let value = self.statement.column(source, column);
		let text = || if is_list { "::text[]" } else { "::text" };
		Ok(match (kind, self.formats) {
			// JavaScript would read it as a double
			(Kind::Numeric, _) | (Kind::Date, Formats { date: DateFormat::Text, .. }) => (sql![value, text()], FieldShape::Value),
			(Kind::Date, _) => (value, FieldShape::Date),
			(Kind::Timestamp | Kind::TimestampTz, Formats { date_time: DateTimeFormat::Text, .. }) => (sql![value, text()], FieldShape::Value),
			(Kind::Timestamp | Kind::TimestampTz, Formats { date_time: DateTimeFormat::Iso8601, .. }) => {
				let iso = |it: Sql| sql!["to_char(", it, r#" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')"#];
				let value = if is_list {
					sql!["(select array_agg(", iso(sql!["i"]), " order by n) from unnest(", value, ") with ordinality l(i, n))"]
				} else {
					iso(value)
				};
				(value, FieldShape::Value)
			}
			(Kind::Timestamp | Kind::TimestampTz, _) => (value, FieldShape::DateTime),
			_ => (value, FieldShape::Value),
		})
	}
}

/// The most arguments a function of PostgreSQL takes.
const LONGEST: usize = 100;

fn array(values: Vec<Sql>) -> Sql {
	if values.len() <= LONGEST {
		return sql!["json_build_array(", Sql::join(values, ", "), ")"];
	}
	let mut parts = vec![];
	let mut rest = values.into_iter().peekable();
	while rest.peek().is_some() {
		parts.push(array(rest.by_ref().take(LONGEST).collect()));
	}
	array(parts)
}
