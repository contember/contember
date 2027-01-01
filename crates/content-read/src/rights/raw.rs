use super::physical::{Link, Physical, PhysicalName};
use super::rule::{Expression, Leaf};
use crate::logic::Test;
use crate::schema::{ColumnId, EntityId, Kind, Model, RelationId};
use crate::sql::{Chunk, Sql, sql};

/// Raw tables, for rules only: a rule is evaluated as its author wrote it, not through other rules. Never leaves `rights`.
pub(super) struct Raw<'a> {
	model: &'a Model,
	physical: &'a Physical,
	database_schema: &'a PhysicalName,
	aliases: &'a mut u32,
	rows: Vec<Row>,
	/// To-one hops of the row the rules are about.
	joins: Sql,
}

struct Row {
	entity: EntityId,
	alias: u32,
	hops: Vec<(RelationId, usize)>,
}

const ROOT: usize = 0;

impl<'a> Raw<'a> {
	pub fn new(model: &'a Model, physical: &'a Physical, database_schema: &'a PhysicalName, aliases: &'a mut u32, entity: EntityId) -> Self {
		let mut raw = Self { model, physical, database_schema, aliases, rows: vec![], joins: Sql::default() };
		raw.add(entity);
		raw
	}
	/// `<table> <alias>` and the hops the rules took from it.
	pub fn from(&mut self) -> Sql {
		sql![self.table(ROOT), std::mem::take(&mut self.joins)]
	}
	pub fn compile_root(&mut self, expression: &Expression) -> Sql {
		let mut joins = std::mem::take(&mut self.joins);
		let condition = self.compile(ROOT, expression, &mut joins);
		self.joins = joins;
		condition
	}
	pub fn compile_test(&mut self, column: ColumnId, test: &Test) -> Sql {
		self.test(ROOT, column, test)
	}
	pub fn root_column(&self, column: ColumnId) -> Sql {
		self.column(ROOT, column)
	}
	/// The id of a row of a view: a hash of its sources, the one the engine makes of the same values.
	pub fn view_id(&self) -> Sql {
		let Row { entity, alias, .. } = self.rows[ROOT];
		let parts = self.physical.table(entity).id_source.iter().map(|(name, kind)| {
			let column = sql![Chunk::Alias(alias), ".", Chunk::Name(name.clone())];
			let text = match kind {
				// how JavaScript writes a date where the server runs in UTC
				Kind::Date => sql!["to_char(", column, ", 'Dy Mon DD YYYY \"00:00:00 GMT+0000 (Coordinated Universal Time)\"')"],
				_ => sql![column, "::text"],
			};
			sql!["convert_to(coalesce(", text, ", ''), 'UTF8')"]
		});
		let bytes = Sql::join(parts, " || '\\x00'::bytea || ");
		// version 8 and the variant of RFC 4122
		let variant = "translate(substr(h, 17, 1), '0123456789abcdef', '89ab89ab89ab89ab')";
		sql!["(select overlay(overlay(h placing '8' from 13 for 1) placing ", variant, " from 17 for 1)::uuid from md5(", bytes, ") h)"]
	}
	/// This side of a link: the foreign key where it is a column of this table, the primary key elsewhere.
	pub fn root_link(&self, relation: RelationId) -> Sql {
		self.link(ROOT, relation)
	}

	fn add(&mut self, entity: EntityId) -> usize {
		let alias = self.alias();
		self.rows.push(Row { entity, alias, hops: vec![] });
		self.rows.len() - 1
	}
	fn alias(&mut self) -> u32 {
		*self.aliases += 1;
		*self.aliases - 1
	}
	fn table(&self, row: usize) -> Sql {
		let Row { entity, alias, .. } = self.rows[row];
		sql![self.name(&self.physical.table(entity).name), " ", Chunk::Alias(alias)]
	}
	fn name(&self, table: &PhysicalName) -> Sql {
		sql![Chunk::Name(self.database_schema.clone()), ".", Chunk::Name(table.clone())]
	}
	fn column(&self, row: usize, column: ColumnId) -> Sql {
		let Row { entity, alias, .. } = self.rows[row];
		sql![Chunk::Alias(alias), ".", Chunk::Name(self.physical.column(entity, column))]
	}
	fn link(&self, row: usize, relation: RelationId) -> Sql {
		let Row { entity, alias, .. } = self.rows[row];
		match self.physical.link(entity, relation) {
			Link::Owning { column } => sql![Chunk::Alias(alias), ".", Chunk::Name(column.clone())],
			Link::Inverse { .. } | Link::Junction { .. } => self.column(row, ColumnId::PRIMARY),
		}
	}
	fn test(&self, row: usize, column: ColumnId, test: &Test) -> Sql {
		test.compile(self.column(row, column), self.model.column(self.rows[row].entity, column).ty)
	}

	/// `joins` belong to the innermost list the row is in.
	fn compile(&mut self, row: usize, expression: &Expression, joins: &mut Sql) -> Sql {
		expression.compile(false, &mut |leaf, _| match leaf {
			Leaf::Column(column, test) => self.test(row, *column, test),
			Leaf::Has(relation, item) if self.model.relation(self.rows[row].entity, *relation).is_many() => self.exists(row, *relation, item),
			Leaf::Has(relation, item) => {
				let target = self.hop(row, *relation, joins);
				self.compile(target, item, joins)
			}
		})
	}
	fn hop(&mut self, row: usize, relation: RelationId, joins: &mut Sql) -> usize {
		if let Some((_, known)) = self.rows[row].hops.iter().find(|(it, _)| *it == relation) {
			return *known;
		}
		let target = self.add(self.model.relation(self.rows[row].entity, relation).target);
		let (_, on) = self.connect(row, relation, target);
		crate::sql::Piece::add_to(sql![" left join ", self.table(target), " on ", on], joins);
		self.rows[row].hops.push((relation, target));
		target
	}
	fn exists(&mut self, row: usize, relation: RelationId, item: &Expression) -> Sql {
		let target = self.add(self.model.relation(self.rows[row].entity, relation).target);
		let (from, on) = self.connect(row, relation, target);
		let mut joins = Sql::default();
		let condition = self.compile(target, item, &mut joins);
		sql!["exists (select 1 from ", from, joins, " where ", on, " and ", condition, ")"]
	}
	/// What to read to get from a row to the target, and the condition that links them.
	fn connect(&mut self, row: usize, relation: RelationId, target: usize) -> (Sql, Sql) {
		match self.physical.link(self.rows[row].entity, relation) {
			Link::Owning { .. } => (self.table(target), sql![self.column(target, ColumnId::PRIMARY), " = ", self.link(row, relation)]),
			Link::Inverse { by } => (self.table(target), sql![self.link(target, *by), " = ", self.link(row, relation)]),
			Link::Junction { table, own, other } => {
				let j = self.alias();
				let joined = sql![self.column(target, ColumnId::PRIMARY), " = ", Chunk::Alias(j), ".", Chunk::Name(other.clone())];
				(
					sql![self.name(table), " ", Chunk::Alias(j), " join ", self.table(target), " on ", joined],
					sql![Chunk::Alias(j), ".", Chunk::Name(own.clone()), " = ", self.link(row, relation)],
				)
			}
		}
	}
}
