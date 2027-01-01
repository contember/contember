//! A read of many relations as a few smaller statements.
//!
//! PostgreSQL plans every sub-query of a statement, also those below a relation that leads nowhere. With enough of them the planning costs more than
//! everything else. So the first statement brings only ids of the rows deep in the tree, and what the client asks of them comes in later queries: one
//! for all places that ask the same of the same entity, and none where there are no ids.
use super::query::FieldInput;
use crate::schema::{ColumnId, EntityId, Field, Kind, Model};
use serde_json::json;

/// Relations read by one statement. The planning of one costs about a third of a millisecond, one more statement about as much as two of them.
pub const LARGEST: usize = 64;
/// Relations taken out of the first statement by one later query. Fewer are not worth it.
const LEAST: usize = 3;
/// Levels of relations the first statement reads whole.
const WHOLE_LEVELS: usize = 2;

/// Takes out of `fields` what is left for later and returns the queries for it, without the ids.
pub fn split(model: &Model, entity: EntityId, fields: &mut [FieldInput], largest: usize, comes_once: &dyn Fn(EntityId) -> bool) -> Vec<String> {
	if relations(fields) <= largest {
		return vec![];
	}
	let mut places = vec![];
	find(model, entity, fields, comes_once, 0, &mut places);
	let mut later: Vec<(String, Vec<Place>)> = vec![];
	for (query, place) in places {
		match later.iter_mut().find(|(known, _)| *known == query) {
			Some((_, same)) => same.push(place),
			None => later.push((query, vec![place])),
		}
	}
	later.retain(|(_, places)| places.iter().map(|it| relations(it.fields)).sum::<usize>() >= LEAST);
	for (at, (_, places)) in later.iter_mut().enumerate() {
		for Place { id, fields, later } in places {
			**fields = vec![FieldInput::of(id)];
			**later = Some(at);
		}
	}
	later.into_iter().map(|(query, _)| query).collect()
}

/// A relation whose rows can be read by a later query.
struct Place<'f> {
	id: &'f str,
	fields: &'f mut Vec<FieldInput>,
	later: &'f mut Option<usize>,
}

fn relations(fields: &[FieldInput]) -> usize {
	fields.iter().filter_map(|it| it.fields.as_deref()).map(|it| 1 + relations(it)).sum()
}

fn find<'f>(
	model: &'f Model,
	entity: EntityId,
	fields: &'f mut [FieldInput],
	comes_once: &dyn Fn(EntityId) -> bool,
	level: usize,
	into: &mut Vec<(String, Place<'f>)>,
) {
	for FieldInput { name, page, fields, later, .. } in fields {
		let (Some(Field::Relation(relation)), Some(fields)) = (model.entity(entity).field(name), fields) else { continue };
		let target = model.relation(entity, relation).target;
		let (of, id) = (model.entity(target), model.column(target, ColumnId::PRIMARY));
		let is_deeper = fields.iter().any(|it| matches!(of.field(&it.name), Some(Field::Relation(_))));
		// a row has to be found again by its id: one of a view may be made up, and of these types it comes back just as it went
		let has_id = !of.is_view && matches!(id.ty.kind, Kind::Uuid | Kind::Int | Kind::Text) && comes_once(target);
		if level >= WHOLE_LEVELS && page.is_none() && is_deeper && has_id {
			let query = json!({ "operation": "rows", "entity": of.name, "fields": fields }).to_string();
			into.push((query, Place { id: &id.name, fields, later }));
		} else {
			find(model, target, fields, comes_once, level + 1, into);
		}
	}
}
