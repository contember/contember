use super::{ColumnType, Order, input};
use crate::Error;
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct EntityId(u32);
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ColumnId(u32);
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct RelationId(u32);

impl EntityId {
	pub fn index(self) -> usize {
		self.0 as usize
	}
}
impl ColumnId {
	/// The primary key is the first column of every entity.
	pub const PRIMARY: Self = Self(0);
	pub fn index(self) -> usize {
		self.0 as usize
	}
}
impl RelationId {
	pub fn index(self) -> usize {
		self.0 as usize
	}
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Field {
	Column(ColumnId),
	Relation(RelationId),
}

pub struct Column {
	pub name: String,
	pub ty: ColumnType,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelationKind {
	OneHasOne,
	ManyHasOne,
	OneHasMany,
	ManyHasMany,
}
pub struct Relation {
	pub name: String,
	pub target: EntityId,
	pub kind: RelationKind,
	/// The relation of the target that holds the link, if it is on the other side.
	pub owned_by: Option<RelationId>,
	/// The order the schema gives to its rows, if the relation has one of its own.
	pub order: Option<Vec<Order>>,
}
pub struct Entity {
	pub name: String,
	pub columns: Vec<Column>,
	pub relations: Vec<Relation>,
	/// The order of its rows where a client asks for none.
	pub order: Vec<Order>,
	/// A row of a view has no id of its own.
	pub is_view: bool,
	fields: HashMap<String, Field>,
	unique: Vec<Vec<Field>>,
}

/// All the query compiler ever sees of a schema. It has no names of tables and columns in the database.
pub struct Model {
	entities: Vec<Entity>,
	names: HashMap<String, EntityId>,
}

fn id(index: usize) -> Result<u32, Error> {
	u32::try_from(index).map_err(|_| Error::Schema("too many items".into()))
}

impl Model {
	pub fn parse(input: &input::Model) -> Result<Self, Error> {
		let names =
			input.entities.keys().enumerate().map(|(i, name)| Ok((name.clone(), EntityId(id(i)?)))).collect::<Result<HashMap<_, _>, Error>>()?;
		let entities = input.entities.iter().map(|(name, entity)| Entity::parse(name, entity, &names)).collect::<Result<Vec<_>, _>>()?;
		let mut model = Self { entities, names };
		model.add_owners(input);
		model.add_orders(input)?;
		Ok(model)
	}
	fn add_owners(&mut self, input: &input::Model) {
		for (index, entity) in input.entities.values().enumerate() {
			for at in 0..self.entities[index].relations.len() {
				let Relation { name, target, .. } = &self.entities[index].relations[at];
				let owner = entity.fields.get(name).and_then(|it| it.owned_by.as_ref()).and_then(|it| self.entity(*target).field(it));
				if let Some(Field::Relation(owner)) = owner {
					self.entities[index].relations[at].owned_by = Some(owner);
				}
			}
		}
	}
	fn add_orders(&mut self, input: &input::Model) -> Result<(), Error> {
		for (index, (name, entity)) in input.entities.iter().enumerate() {
			let invalid = |e: String| Error::Schema(format!("order of {name}: {e}"));
			let order = Order::defaults(self, self.names[name], &entity.order_by).map_err(invalid)?;
			let of_relation = |it: &Relation| {
				let order = entity.fields.get(&it.name).and_then(|field| field.order_by.as_ref());
				order.map(|order| Order::defaults(self, it.target, order)).transpose()
			};
			let of_relations = self.entities[index].relations.iter().map(of_relation).collect::<Result<Vec<_>, _>>().map_err(invalid)?;
			let entity = &mut self.entities[index];
			entity.order = order;
			for (relation, order) in entity.relations.iter_mut().zip(of_relations) {
				relation.order = order;
			}
		}
		Ok(())
	}
	pub fn find(&self, name: &str) -> Option<EntityId> {
		self.names.get(name).copied()
	}
	pub fn entity(&self, id: EntityId) -> &Entity {
		&self.entities[id.index()]
	}
	pub fn entities(&self) -> impl Iterator<Item = (EntityId, &Entity)> {
		self.entities.iter().map(|it| (self.names[&it.name], it))
	}
	pub fn column(&self, entity: EntityId, column: ColumnId) -> &Column {
		&self.entity(entity).columns[column.index()]
	}
	pub fn relation(&self, entity: EntityId, relation: RelationId) -> &Relation {
		&self.entity(entity).relations[relation.index()]
	}
}

impl Entity {
	fn parse(name: &str, input: &input::Entity, names: &HashMap<String, EntityId>) -> Result<Self, Error> {
		let invalid = |field: &str, message: &str| Error::Schema(format!("{name}.{field}: {message}"));
		let mut entity = Self {
			name: name.into(),
			columns: vec![],
			relations: vec![],
			order: vec![],
			is_view: input.view.is_some(),
			fields: HashMap::new(),
			unique: vec![],
		};
		let primary = input.fields.get(&input.primary).ok_or_else(|| invalid(&input.primary, "the primary key does not exist"))?;
		let others = input.fields.iter().filter(|(field, _)| **field != input.primary);
		for (field, it) in std::iter::once((&input.primary, primary)).chain(others) {
			let found = if let Some(target) = &it.target {
				let target = *names.get(target).ok_or_else(|| invalid(field, "leads to an unknown entity"))?;
				let kind = match it.ty.as_str() {
					"OneHasOne" => RelationKind::OneHasOne,
					"ManyHasOne" => RelationKind::ManyHasOne,
					"OneHasMany" => RelationKind::OneHasMany,
					"ManyHasMany" => RelationKind::ManyHasMany,
					_ => return Err(invalid(field, "unknown type of a relation")),
				};
				entity.relations.push(Relation { name: field.clone(), target, kind, owned_by: None, order: None });
				Field::Relation(RelationId(id(entity.relations.len() - 1)?))
			} else {
				entity.columns.push(Column { name: field.clone(), ty: ColumnType::of(it) });
				Field::Column(ColumnId(id(entity.columns.len() - 1)?))
			};
			entity.fields.insert(field.clone(), found);
		}
		if entity.columns.is_empty() || entity.fields.get(&input.primary) != Some(&Field::Column(ColumnId::PRIMARY)) {
			return Err(invalid(&input.primary, "the primary key is not a column"));
		}
		for unique in &input.unique {
			let fields = unique.fields.iter().map(|it| entity.field(it).ok_or_else(|| invalid(it, "a unique key of what does not exist")));
			let fields = fields.collect::<Result<_, _>>()?;
			entity.unique.push(fields);
		}
		Ok(entity)
	}
	pub fn field(&self, name: &str) -> Option<Field> {
		self.fields.get(name).copied()
	}

	/// Whether a value for each of these fields can fit one row at most.
	pub fn is_unique_by(&self, fields: &[Field]) -> bool {
		fields.iter().any(|it| match it {
			Field::Column(column) => *column == ColumnId::PRIMARY,
			// a row at the other end belongs to one row here
			Field::Relation(relation) => {
				matches!(self.relations[relation.index()].kind, RelationKind::OneHasOne | RelationKind::OneHasMany)
			}
		}) || self.unique.iter().any(|unique| unique.iter().all(|it| fields.contains(it)))
	}
}

impl Entity {
	pub fn relations(&self) -> impl Iterator<Item = (RelationId, &Relation)> {
		(0..).map(RelationId).zip(&self.relations)
	}
}

impl Relation {
	/// Leads to a list, not to one row.
	pub fn is_many(&self) -> bool {
		matches!(self.kind, RelationKind::OneHasMany | RelationKind::ManyHasMany)
	}
}
