use super::input::{self, Direction};
use super::{ColumnId, EntityId, Field, Model, RelationId};

/// One key of an order: a column of the row, or of a row to-one relations lead to.
#[derive(Debug, Clone)]
pub struct Order {
	pub path: Vec<RelationId>,
	pub column: ColumnId,
	pub direction: Direction,
}

impl Order {
	pub fn primary() -> Self {
		Self { path: vec![], column: ColumnId::PRIMARY, direction: Direction::Asc }
	}

	pub fn is_by_primary(&self) -> bool {
		self.path.is_empty() && self.column == ColumnId::PRIMARY
	}

	pub fn over<'n>(model: &Model, entity: EntityId, path: impl IntoIterator<Item = &'n str>, direction: Direction) -> Result<Self, String> {
		let (mut at, mut relations, mut column) = (entity, vec![], None);
		for name in path {
			let name_at = || format!("{}.{name}", model.entity(at).name);
			if column.is_some() {
				return Err(format!("{}: a column leads nowhere", name_at()));
			}
			match model.entity(at).field(name) {
				Some(Field::Column(found)) => column = Some(found),
				Some(Field::Relation(relation)) if !model.relation(at, relation).is_many() => {
					relations.push(relation);
					at = model.relation(at, relation).target;
				}
				Some(Field::Relation(_)) => return Err(format!("{}: cannot order by a list", name_at())),
				None => return Err(format!("{} does not exist", name_at())),
			}
		}
		let column = column.ok_or("an order has to end with a column")?;
		Ok(Self { path: relations, column, direction })
	}

	pub(super) fn defaults(model: &Model, entity: EntityId, input: &[input::OrderBy]) -> Result<Vec<Self>, String> {
		input.iter().filter(|it| !it.path.is_empty()).map(|it| Self::over(model, entity, it.path.iter().map(String::as_str), it.direction)).collect()
	}
}
