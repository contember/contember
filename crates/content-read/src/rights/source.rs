use super::Shortcuts;
use super::grants::{EntityRights, Operation, Rights};
use super::known::{Back, Known, Step};
use super::physical::{Link, Physical, PhysicalName};
use super::raw::Raw;
use super::rule::Rule;
use crate::logic::Test;
use crate::schema::{ColumnId, ColumnType, EntityId, Field, Kind, Model, RelationId};
use crate::sql::{Chunk, Sql, sql};
use std::fmt::Write;

/// Whether a row was reached as the root of a query, or over a relation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope {
	Root,
	Nested,
}

/// What a role sees of one entity: `select <masked cells> from <table> where <row rule>`. Hidden cells are NULL, hidden rows are not there, and a
/// query has no other place to read from. Only a `Statement` can make one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Source(usize);

/// A test the user's filter needs to be TRUE for a row to stay. The source may repeat it over the raw value for the sake of an index:
/// a masked cell passes only where the raw one does. That is not so for a test that holds on NULL, and the source leaves it out.
pub struct Hint<'q> {
	pub column: ColumnId,
	pub test: &'q Test,
}

/// Rows at the other end of a relation: read them from `from`, linked by `on`.
pub struct Related {
	pub source: Source,
	pub from: Sql,
	pub on: Sql,
}

/// One statement in the making.
pub struct Statement<'a> {
	model: &'a Model,
	physical: &'a Physical,
	rights: &'a Rights<'a>,
	database_schema: PhysicalName,
	shortcuts: Shortcuts,
	aliases: u32,
	sources: Vec<State>,
}

struct State {
	entity: EntityId,
	scope: Scope,
	alias: u32,
	cells: Vec<Cell>,
	hints: Vec<(ColumnId, Test)>,
	/// What the way here enforces on the row, without the rules of this source.
	path: Known,
	reach: Reach,
	hops: Vec<(RelationId, Source)>,
	/// Hops of this source and of its hops; only on the source the others are joined to.
	joins: Vec<Sql>,
	joined_to: Option<Source>,
	/// The role never reads a link on the way here, so no row comes and nothing has to be computed to find that out.
	is_out_of_reach: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Cell {
	Value(ColumnId),
	/// This side of a link: the foreign key on the owning side, the primary key elsewhere.
	Link(RelationId),
	/// Whether the role may do this with the field of this row.
	Allowed(Operation, Field),
	/// The id of a row of a view, made of other columns.
	ViewId,
}

/// When the row of a source is missing, does the role know that there is nothing?
#[derive(Debug, Clone)]
enum Reach {
	/// The row is there, or the role reads the link and the target without any rule and sees that there is none.
	Open,
	/// Only if this holds. Otherwise "hidden" and "not there" look the same.
	When(Sql),
}

impl<'a> Statement<'a> {
	pub(super) fn new(model: &'a Model, physical: &'a Physical, rights: &'a Rights<'a>, database_schema: PhysicalName, shortcuts: Shortcuts) -> Self {
		Self { model, physical, rights, database_schema, shortcuts, aliases: 0, sources: vec![] }
	}

	pub fn root(&mut self, entity: EntityId, hints: Vec<Hint>) -> Source {
		self.add(entity, Scope::Root, hints, Known::default(), Reach::Open, None)
	}

	/// Rows some relation leads to, for a query that comes back to them by their ids.
	pub fn reached(&mut self, entity: EntityId, hints: Vec<Hint>) -> Source {
		self.add(entity, Scope::Nested, hints, Known::default(), Reach::Open, None)
	}

	pub fn entity(&self, source: Source) -> EntityId {
		self.sources[source.0].entity
	}

	pub fn alias(&self, source: Source) -> Sql {
		sql![Chunk::Alias(self.sources[source.0].alias)]
	}

	/// The source with every to-one hop taken from it.
	pub fn from(&self, source: Source) -> Sql {
		sql![Chunk::From(source)]
	}

	/// The value the role sees: NULL when it may not read it.
	pub fn column(&mut self, source: Source, column: ColumnId) -> Sql {
		self.cell(source, Cell::Value(column))
	}

	/// Whether the role may read the column, as a condition that is never NULL. `None`: it always may.
	pub fn readable(&mut self, source: Source, column: ColumnId) -> Option<Sql> {
		let state = &self.sources[source.0];
		let rights = self.rights.of(state.entity, state.scope);
		let rule = rights.column(column);
		if column == ColumnId::PRIMARY || rule.is_always() || *rule == rights.row {
			return match &state.reach {
				Reach::Open => None,
				Reach::When(it) => Some(it.clone()),
			};
		}
		if rule.is_never() {
			return Some(sql!["false"]);
		}
		Some(sql!["coalesce(", self.cell(source, Cell::Allowed(Operation::Read, Field::Column(column))), ", false)"])
	}

	/// Whether the role may do this with the field, as true or false for a row that is there.
	pub fn is_allowed(&mut self, source: Source, operation: Operation, field: Field) -> Sql {
		self.rights.ask(self.entity(source), operation);
		self.cell(source, Cell::Allowed(operation, field))
	}

	/// The id as the client gets it. `None`: it cannot be made here.
	pub fn view_id(&mut self, source: Source) -> Option<Sql> {
		let table = self.physical.table(self.entity(source));
		if table.id_source.is_empty() {
			return Some(self.column(source, ColumnId::PRIMARY));
		}
		table.has_known_id().then(|| self.cell(source, Cell::ViewId))
	}

	/// The one related row, joined to this source.
	pub fn one(&mut self, source: Source, relation: RelationId) -> Source {
		if let Some((_, known)) = self.sources[source.0].hops.iter().find(|(it, _)| *it == relation) {
			return *known;
		}
		let root = self.sources[source.0].joined_to.unwrap_or(source);
		let Related { source: target, on, .. } = self.reach(source, relation, vec![], Some(root));
		let is_open = {
			let state = &self.sources[source.0];
			let target_rights = self.rights.of(self.entity(target), Scope::Nested);
			let owning = match self.physical.link(state.entity, relation) {
				Link::Inverse { by } => target_rights.relation(*by).is_always(),
				Link::Owning { .. } | Link::Junction { .. } => true,
			};
			let rights = self.rights.of(state.entity, state.scope);
			let own = rights.relation(relation);
			// a link the role reads on every row it sees says openly that nothing is there
			owning && target_rights.row.is_always() && (own.is_always() || *own == rights.row)
		};
		let reach = if is_open {
			self.sources[source.0].reach.clone()
		} else {
			// the cell the two are linked by, because a view may have no id to read
			let link = match self.physical.link(self.entity(source), relation) {
				Link::Inverse { by } => Cell::Link(*by),
				Link::Owning { .. } | Link::Junction { .. } => Cell::Value(ColumnId::PRIMARY),
			};
			Reach::When(sql!["(", self.cell(target, link), " is not null)"])
		};
		self.sources[target.0].reach = reach;
		self.sources[root.0].joins.push(sql![" left join ", Chunk::Source(target), " on ", on]);
		self.sources[source.0].hops.push((relation, target));
		target
	}

	/// Related rows, one or many, to be read in a subquery.
	pub fn related(&mut self, source: Source, relation: RelationId, hints: Vec<Hint>) -> Related {
		self.reach(source, relation, hints, None)
	}

	fn add(&mut self, entity: EntityId, scope: Scope, hints: Vec<Hint>, path: Known, reach: Reach, joined_to: Option<Source>) -> Source {
		let hints = hints.into_iter().filter(|it| it.test.on_null() != Some(true)).map(|it| (it.column, it.test.clone())).collect();
		let alias = self.next_alias();
		self.sources.push(State {
			entity,
			scope,
			alias,
			cells: vec![],
			hints,
			path,
			reach,
			hops: vec![],
			joins: vec![],
			joined_to,
			is_out_of_reach: false,
		});
		Source(self.sources.len() - 1)
	}

	fn next_alias(&mut self) -> u32 {
		self.aliases += 1;
		self.aliases - 1
	}

	/// The condition of a link compares two cells, each masked by the rule of its own field, so the field that owns a link governs it
	/// from both sides. A many-to-many link is no cell of a row, there each side is governed by the field it is read through.
	fn reach(&mut self, source: Source, relation: RelationId, hints: Vec<Hint>, joined_to: Option<Source>) -> Related {
		let entity = self.entity(source);
		let path = self.path_over(source, relation);
		let target = self.add(self.model.relation(entity, relation).target, Scope::Nested, hints, path, Reach::Open, joined_to);
		let State { scope, is_out_of_reach, .. } = self.sources[source.0];
		self.sources[target.0].is_out_of_reach = is_out_of_reach || self.rights.of(entity, scope).relation(relation).is_never();
		let own = self.cell(source, Cell::Link(relation));
		let physical = self.physical;
		match physical.link(entity, relation) {
			Link::Owning { .. } => {
				let on = sql![self.column(target, ColumnId::PRIMARY), " = ", own];
				Related { source: target, from: self.from(target), on }
			}
			Link::Inverse { by } => {
				let on = sql![self.cell(target, Cell::Link(*by)), " = ", own];
				Related { source: target, from: self.from(target), on }
			}
			Link::Junction { table, own: own_column, other } => {
				let j = self.next_alias();
				let table = sql![Chunk::Name(self.database_schema.clone()), ".", Chunk::Name(table.clone()), " ", Chunk::Alias(j)];
				let joined = sql![self.column(target, ColumnId::PRIMARY), " = ", Chunk::Alias(j), ".", Chunk::Name(other.clone())];
				let on = sql![Chunk::Alias(j), ".", Chunk::Name(own_column.clone()), " = ", own];
				Related { source: target, from: sql![table, " join ", self.from(target), " on ", joined], on }
			}
		}
	}

	/// What holds on the row at the other end: the path here, the row rule, and the rule of the relation, which masks the cell the two are linked by.
	fn path_over(&self, source: Source, relation: RelationId) -> Known {
		let State { entity, scope, path, .. } = &self.sources[source.0];
		// a link to a view does not say to which of its rows
		let to_one = |it| (!self.model.entity(*entity).is_view).then_some(Back::ToOne(it));
		let step = match self.physical.link(*entity, relation) {
			Link::Owning { .. } => {
				let target = self.model.relation(*entity, relation).target;
				let back = self
					.physical
					.back(*entity, relation)
					.and_then(|it| if self.model.relation(target, it).is_many() { Some(Back::ToMany(it)) } else { to_one(it) });
				Step { to_one: Some(relation), back }
			}
			Link::Inverse { by } => Step { to_one: (!self.model.relation(*entity, relation).is_many()).then_some(relation), back: to_one(*by) },
			Link::Junction { .. } => return Known::default(),
		};
		if !self.shortcuts.inherited {
			return Known::default();
		}
		let rights = self.rights.of(*entity, *scope);
		rights.relation(relation).enforced_on(rights.row.enforced_on(path.clone())).about_one_row(self.model, *entity).next(step)
	}

	fn cell(&mut self, source: Source, cell: Cell) -> Sql {
		let State { cells, alias, .. } = &mut self.sources[source.0];
		let index = cells.iter().position(|it| *it == cell).unwrap_or_else(|| {
			cells.push(cell);
			cells.len() - 1
		});
		sql![Chunk::Alias(*alias), ".", numbered(Chunk::Cell, index)]
	}

	fn render(&mut self, source: Source) -> Sql {
		let State { entity, scope, alias, cells, hints, path, is_out_of_reach, .. } = &self.sources[source.0];
		let (entity, rights) = (*entity, self.rights.of(*entity, *scope));
		let on_row = rights.row.enforced_on(path.clone());
		let rules: Vec<Rule> = cells
			.iter()
			.map(|it| {
				let rule = it.rule(rights);
				if *is_out_of_reach {
					return Rule::fixed(false);
				}
				// a rule equal to the row rule says nothing new
				if *rule == rights.row { Rule::fixed(true) } else { rule.under(&on_row) }
			})
			.collect();
		let mut raw = Raw::new(self.model, self.physical, &self.database_schema, &mut self.aliases, entity);
		let mut guards = Guards { rules: &rules, shared: self.shortcuts.shared, known: vec![], once: vec![] };
		let mut columns = vec![];
		for (i, (cell, rule)) in cells.iter().zip(&rules).enumerate() {
			let value = match cell {
				Cell::Allowed(..) if rule.is_always() => sql!["true"],
				Cell::Allowed(..) if rule.is_never() => sql!["false"],
				Cell::Allowed(..) => sql!["(", guards.get(rule, &mut raw), " is true)"],
				_ if rule.is_never() => {
					let ty = cell.ty(self.model, self.physical, entity);
					sql!["null::", ty.kind.sql(), if ty.is_list { "[]" } else { "" }]
				}
				Cell::ViewId => guards.mask(rule, raw.view_id(), &mut raw),
				Cell::Value(column) => guards.mask(rule, raw.root_column(*column), &mut raw),
				Cell::Link(relation) => guards.mask(rule, raw.root_link(*relation), &mut raw),
			};
			columns.push(sql![value, " as ", numbered(Chunk::Cell, i)]);
		}
		let row = if *is_out_of_reach { Rule::fixed(false) } else { rights.row.under(path) };
		let mut conditions: Vec<Sql> = if row.is_always() { vec![] } else { vec![row.compile(&mut raw)] };
		let hints = hints.iter().filter(|_| !row.is_never());
		conditions.extend(hints.map(|(column, test)| raw.compile_test(*column, test)));
		let columns = if columns.is_empty() { sql!["1"] } else { Sql::join(columns, ", ") };
		// `offset 0` keeps PostgreSQL from copying the rule back into every cell
		let once = (!guards.once.is_empty()).then(|| sql![" cross join lateral (select ", Sql::join(guards.once, ", "), " offset 0) g"]);
		let condition = (!conditions.is_empty()).then(|| sql![" where ", Sql::join(conditions, " and ")]);
		sql!["(select ", columns, " from ", raw.from(), once, condition, ") ", Chunk::Alias(*alias)]
	}

	/// Text and parameters. A source is written only now, when every column the query asks of it is known.
	pub fn finish(mut self, sql: Sql) -> (String, Vec<String>) {
		let mut out = Output { text: String::with_capacity(4096), parameters: vec![] };
		self.write(sql, &mut out);
		(out.text, out.parameters)
	}

	fn write(&mut self, sql: Sql, out: &mut Output) {
		for chunk in sql.0 {
			match chunk {
				Chunk::Text(it) => out.text.push_str(it),
				Chunk::Alias(n) => out.numbered('t', n),
				Chunk::Cell(n) => out.numbered('c', n),
				Chunk::Guard(n) => out.numbered('g', n),
				Chunk::Name(it) => it.write_to(&mut out.text),
				Chunk::Value(value) => out.parameter(value, None),
				Chunk::Typed(value, kind) => out.parameter(value.into_string(), Some(kind)),
				Chunk::Source(source) => {
					let sql = self.render(source);
					self.write(sql, out);
				}
				Chunk::From(source) => {
					let sql = self.render(source);
					self.write(sql, out);
					for join in std::mem::take(&mut self.sources[source.0].joins) {
						self.write(join, out);
					}
				}
			}
		}
	}
}

impl Cell {
	fn rule(self, rights: &EntityRights) -> &Rule {
		match self {
			Self::Value(ColumnId::PRIMARY) | Self::ViewId => &rights.row,
			Self::Value(column) => rights.column(column),
			Self::Allowed(operation, field) => rights.field(operation, field),
			Self::Link(relation) => rights.relation(relation),
		}
	}
	fn ty(self, model: &Model, physical: &Physical, entity: EntityId) -> ColumnType {
		let (entity, column) = match self {
			Self::Value(column) => (entity, column),
			Self::Allowed(..) | Self::ViewId => (entity, ColumnId::PRIMARY),
			Self::Link(relation) => match physical.link(entity, relation) {
				Link::Owning { .. } => (model.relation(entity, relation).target, ColumnId::PRIMARY),
				Link::Inverse { .. } | Link::Junction { .. } => (entity, ColumnId::PRIMARY),
			},
		};
		model.column(entity, column).ty
	}
}

/// Rules of the cells of one source, a repeated one computed once per row.
struct Guards<'r> {
	rules: &'r [Rule],
	shared: bool,
	known: Vec<(&'r Rule, Sql)>,
	once: Vec<Sql>,
}

impl<'r> Guards<'r> {
	fn get(&mut self, rule: &'r Rule, raw: &mut Raw) -> Sql {
		if let Some((_, known)) = self.known.iter().find(|(it, _)| *it == rule) {
			return known.clone();
		}
		let mut condition = rule.compile(raw);
		if self.shared && self.rules.iter().filter(|it| *it == rule).count() > 1 {
			let name = numbered(Chunk::Guard, self.once.len());
			self.once.push(sql![condition, " as ", name.clone()]);
			condition = sql!["g.", name];
		}
		self.known.push((rule, condition.clone()));
		condition
	}
	fn mask(&mut self, rule: &'r Rule, value: Sql, raw: &mut Raw) -> Sql {
		if rule.is_always() { value } else { sql!["case when ", self.get(rule, raw), " then ", value, " end"] }
	}
}

fn numbered(chunk: fn(u32) -> Chunk, index: usize) -> Chunk {
	// a statement of four billion columns does not get this far
	chunk(u32::try_from(index).unwrap_or(u32::MAX))
}

struct Output {
	text: String,
	parameters: Vec<String>,
}

impl Output {
	fn numbered(&mut self, prefix: char, n: u32) {
		self.text.push(prefix);
		let _ = write!(self.text, "{n}");
	}
	fn parameter(&mut self, value: String, kind: Option<Kind>) {
		self.parameters.push(value);
		let _ = write!(self.text, "${}", self.parameters.len());
		if let Some(kind) = kind {
			let _ = write!(self.text, "::{}", kind.sql());
		}
	}
}
