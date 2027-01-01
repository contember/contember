use crate::Error;
use crate::schema::{ColumnId, EntityId, Field, Kind, Model, RelationId, input};
use std::sync::Arc;

/// The name of a table or a column. Only `rights` can make one, so only `rights` can write one into a statement.
#[derive(Debug, Clone)]
pub struct PhysicalName(Arc<str>);

impl PhysicalName {
	pub(super) fn new(name: &str) -> Self {
		Self(name.into())
	}
	pub(super) fn write_to(&self, sql: &mut String) {
		sql.push('"');
		for c in self.0.chars() {
			if c == '"' {
				sql.push('"');
			}
			sql.push(c);
		}
		sql.push('"');
	}
}

pub(super) enum Link {
	/// The foreign key is a column of this entity.
	Owning { column: PhysicalName },
	/// The foreign key is the relation `by` of the target.
	Inverse { by: RelationId },
	/// Many-to-many, seen from either side.
	Junction { table: PhysicalName, own: PhysicalName, other: PhysicalName },
}

pub(super) struct Table {
	pub name: PhysicalName,
	pub columns: Vec<PhysicalName>,
	pub links: Vec<Link>,
	/// The columns an id of a view is made of.
	pub id_source: Vec<(PhysicalName, Kind)>,
}

impl Table {
	/// Whether the id of a view can be made of its sources here just like in the engine, where JavaScript writes them down.
	pub fn has_known_id(&self) -> bool {
		self.id_source.iter().all(|(_, kind)| {
			matches!(kind, Kind::Uuid | Kind::Text | Kind::Enum | Kind::Int | Kind::BigInt | Kind::Numeric | Kind::Bool | Kind::Time | Kind::Date)
		})
	}
}

pub(super) struct Physical {
	tables: Vec<Table>,
	/// By entity and relation: the relation of the target that leads back over the same foreign key.
	backs: Vec<Vec<Option<RelationId>>>,
}

impl Physical {
	pub fn parse(model: &Model, input: &input::Model) -> Result<Self, Error> {
		let tables = model
			.entities()
			.map(|(id, entity)| {
				let source = input.entities.get(&entity.name).ok_or_else(|| Error::Schema(format!("no entity {}", entity.name)))?;
				let field = |name: &str| source.fields.get(name).ok_or_else(|| Error::Schema(format!("no field {}.{name}", entity.name)));
				let columns = entity
					.columns
					.iter()
					.map(|it| {
						let name = field(&it.name)?.column_name.as_deref();
						name.map(PhysicalName::new).ok_or_else(|| Error::Schema(format!("{}.{} has no column", entity.name, it.name)))
					})
					.collect::<Result<_, _>>()?;
				let links = entity.relations.iter().map(|it| link(model, input, id, field(&it.name)?)).collect::<Result<_, _>>()?;
				let id_source =
					source.view.iter().flat_map(|it| &it.id_source).map(|it| id_source(model, id, it, field(it)?)).collect::<Result<_, _>>()?;
				Ok(Table { name: PhysicalName::new(&source.table_name), columns, links, id_source })
			})
			.collect::<Result<Vec<Table>, Error>>()?;
		let back = |entity: EntityId, relation: RelationId, target: EntityId| {
			let leads_back = |(at, it): &(RelationId, &crate::schema::Relation)| {
				it.target == entity && matches!(tables[target.index()].links[at.index()], Link::Inverse { by } if by == relation)
			};
			let is_owning = matches!(tables[entity.index()].links[relation.index()], Link::Owning { .. });
			model.entity(target).relations().filter(|_| is_owning).find(leads_back).map(|(at, _)| at)
		};
		let backs = model.entities().map(|(id, entity)| entity.relations().map(|(at, it)| back(id, at, it.target)).collect()).collect();
		Ok(Self { tables, backs })
	}
	pub fn table(&self, entity: EntityId) -> &Table {
		&self.tables[entity.index()]
	}
	pub fn column(&self, entity: EntityId, column: ColumnId) -> PhysicalName {
		self.table(entity).columns[column.index()].clone()
	}
	pub fn link(&self, entity: EntityId, relation: RelationId) -> &Link {
		&self.table(entity).links[relation.index()]
	}
	pub fn back(&self, entity: EntityId, owning: RelationId) -> Option<RelationId> {
		self.backs[entity.index()][owning.index()]
	}
}

fn id_source(model: &Model, entity: EntityId, name: &str, input: &input::Field) -> Result<(PhysicalName, Kind), Error> {
	let (column, ty) = match model.entity(entity).field(name) {
		Some(Field::Column(column)) => (input.column_name.as_ref(), Some(model.column(entity, column).ty)),
		Some(Field::Relation(relation)) => {
			let target = model.relation(entity, relation).target;
			(input.joining_column.as_ref().map(|it| &it.column_name), Some(model.column(target, ColumnId::PRIMARY).ty))
		}
		None => (None, None),
	};
	let (column, ty) = column.zip(ty).ok_or_else(|| Error::Schema(format!("{}: an id cannot be made of {name}", model.entity(entity).name)))?;
	Ok((PhysicalName::new(column), if ty.is_list { Kind::Other } else { ty.kind }))
}

fn link(model: &Model, input: &input::Model, entity: EntityId, field: &input::Field) -> Result<Link, Error> {
	let invalid = || Error::Schema(format!("a relation of {} has no usable link", model.entity(entity).name));
	if let Some(it) = &field.joining_column {
		return Ok(Link::Owning { column: PhysicalName::new(&it.column_name) });
	}
	if let Some(it) = &field.joining_table {
		let [table, own, other] =
			[&it.table_name, &it.joining_column.column_name, &it.inverse_joining_column.column_name].map(|it| PhysicalName::new(it));
		return Ok(Link::Junction { table, own, other });
	}
	let (target, by) = field.target.as_ref().zip(field.owned_by.as_ref()).ok_or_else(invalid)?;
	let owner = input.entities.get(target).and_then(|it| it.fields.get(by)).ok_or_else(invalid)?;
	if let Some(it) = &owner.joining_table {
		let [table, own, other] =
			[&it.table_name, &it.inverse_joining_column.column_name, &it.joining_column.column_name].map(|it| PhysicalName::new(it));
		return Ok(Link::Junction { table, own, other });
	}
	match model.find(target).and_then(|it| model.entity(it).field(by)) {
		Some(Field::Relation(by)) if owner.joining_column.is_some() => Ok(Link::Inverse { by }),
		_ => Err(invalid()),
	}
}
