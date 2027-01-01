use super::Shortcuts;
use super::physical::{Physical, PhysicalName};
use super::rule::{Rule, Template, Variables};
use super::source::{Scope, Statement};
use crate::Error;
use crate::schema::input::{self, Permission};
use crate::schema::{ColumnId, Entity, EntityId, Field, Model, RelationId};
use serde_json::{Map, Value};
use std::cell::OnceCell;
use std::collections::BTreeMap;

/// Rules of all roles, and where the data is.
pub struct Policy {
	pub(super) physical: Physical,
	roles: BTreeMap<String, Role>,
}

struct Role {
	inherits: Vec<String>,
	/// By entity.
	grants: Vec<Grants>,
}

#[derive(Default)]
struct Grants {
	/// A rule that says nonsense stops only the reads that need it: the other roles and entities of a deployed schema work.
	templates: Vec<Result<Template, String>>,
	read: Granted,
	update: Granted,
}

#[derive(Default)]
struct Granted {
	root: Vec<(Field, Grant)>,
	/// Added to `root` for a row reached over a relation.
	through: Vec<(Field, Grant)>,
}

#[derive(Clone, Copy)]
enum Grant {
	Always,
	Template(usize),
}

impl Granted {
	/// What is wrong with a rule it uses.
	fn invalid<'a>(&self, templates: &'a [Result<Template, String>]) -> Option<&'a String> {
		self.root.iter().chain(&self.through).find_map(|(_, grant)| match grant {
			Grant::Always => None,
			Grant::Template(i) => templates[*i].as_ref().err(),
		})
	}
}

impl Policy {
	pub fn parse(model: &Model, input: &input::Schema) -> Result<Self, Error> {
		let roles = input.acl.roles.iter().map(|(name, role)| {
			let grants = model.entities().map(|(id, entity)| match role.entities.get(&entity.name) {
				Some(it) => {
					let of = |e: String| format!("role {name}, {}: {e}", entity.name);
					Grants::parse(model, id, it, &of).map_err(|e| Error::Schema(of(e)))
				}
				None => Ok(Grants::default()),
			});
			Ok((name.clone(), Role { inherits: role.inherits.clone(), grants: grants.collect::<Result<_, _>>()? }))
		});
		Ok(Self { physical: Physical::parse(model, &input.model)?, roles: roles.collect::<Result<_, Error>>()? })
	}
}

impl Grants {
	fn parse(model: &Model, entity: EntityId, input: &input::EntityPermissions, of: &dyn Fn(String) -> String) -> Result<Self, String> {
		let mut names = vec![];
		let mut templates = vec![];
		for (name, predicate) in &input.predicates {
			names.push(name);
			templates.push(Template::parse(model, entity, predicate).map_err(|e| of(format!("predicate {name}: {e}"))));
		}
		let fields = |permissions: &input::FieldPermissions| -> Result<Vec<(Field, Grant)>, String> {
			let mut result = vec![];
			for (field, permission) in permissions {
				let found = model.entity(entity).field(field).ok_or_else(|| format!("{field} does not exist"))?;
				match permission {
					Permission::Fixed(false) => {}
					Permission::Fixed(true) => result.push((found, Grant::Always)),
					Permission::Predicate(name) => {
						let index = names.iter().position(|it| *it == name).ok_or_else(|| format!("predicate {name} does not exist"))?;
						result.push((found, Grant::Template(index)));
					}
				}
			}
			Ok(result)
		};
		let granted = |name: &str, root: &input::FieldPermissions, through: &input::FieldPermissions| -> Result<Granted, String> {
			let (declared, root, mut through) = (through, fields(root)?, fields(through)?);
			if !input.operations.no_root.iter().any(|it| it == name) {
				return Ok(Granted { root, through });
			}
			// on a field both of them name, `through` replaces the older spelling, also by `false`
			let is_declared = |field: Field| declared.keys().any(|it| model.entity(entity).field(it) == Some(field));
			through.extend(root.into_iter().filter(|(field, _)| !is_declared(*field)));
			Ok(Granted { root: vec![], through })
		};
		let input::Operations { read, update, through, .. } = &input.operations;
		let (read, update) = (granted("read", read, &through.read)?, granted("update", update, &through.update)?);
		Ok(Self { templates, read, update })
	}
}

/// What one user may read. Rules of an entity are put together when a statement first asks for it.
pub struct Rights<'a> {
	model: &'a Model,
	policy: &'a Policy,
	/// Every role with the roles it inherits, and the prefix of its variables: the role the user has, also for an inherited rule.
	roles: Vec<(String, &'a Role)>,
	variables: Variables,
	entities: Vec<OnceCell<[EntityRights; 2]>>,
	invalid: OnceCell<String>,
}

pub(super) struct EntityRights {
	/// A row is there as soon as one of its cells is.
	pub row: Rule,
	read: FieldRights,
	update: FieldRights,
	/// What is wrong with a rule for updates. It stops only a read that asks what the role may update.
	invalid_update: Option<String>,
}

struct FieldRights {
	columns: Vec<Rule>,
	relations: Vec<Rule>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Operation {
	Read,
	Update,
}

impl EntityRights {
	pub fn column(&self, column: ColumnId) -> &Rule {
		self.field(Operation::Read, Field::Column(column))
	}
	pub fn relation(&self, relation: RelationId) -> &Rule {
		self.field(Operation::Read, Field::Relation(relation))
	}
	pub fn field(&self, operation: Operation, field: Field) -> &Rule {
		let rights = match operation {
			Operation::Read => &self.read,
			Operation::Update => &self.update,
		};
		match field {
			Field::Column(it) => &rights.columns[it.index()],
			Field::Relation(it) => &rights.relations[it.index()],
		}
	}
}

impl<'a> Rights<'a> {
	pub fn new(model: &'a Model, policy: &'a Policy, roles: &[String], variables: Map<String, Value>) -> Self {
		fn collect<'p>(policy: &'p Policy, name: &str, prefix: &str, seen: &mut Vec<String>, into: &mut Vec<(String, &'p Role)>) {
			if let Some(role) = policy.roles.get(name).filter(|_| !seen.iter().any(|it| it == name)) {
				seen.push(name.into());
				into.push((prefix.into(), role));
				role.inherits.iter().for_each(|it| collect(policy, it, prefix, seen, into));
			}
		}
		let mut all = vec![];
		for role in roles {
			collect(policy, role, role, &mut vec![], &mut all);
		}
		let entities = model.entities().map(|_| OnceCell::new()).collect();
		Self { model, policy, roles: all, variables: Variables::new(variables), entities, invalid: OnceCell::new() }
	}

	pub fn statement(&self, database_schema: &str, shortcuts: Shortcuts) -> Statement<'_> {
		Statement::new(self.model, &self.policy.physical, self, PhysicalName::new(database_schema), shortcuts)
	}

	/// Whether a row reached over a relation comes once and always with the same cells. Not if a rule of it goes over a view with more rows for it.
	pub fn comes_once(&self, entity: EntityId) -> bool {
		let EntityRights { row, read, update, .. } = self.of(entity, Scope::Nested);
		let rules = [read, update].into_iter().flat_map(|it| it.columns.iter().chain(&it.relations));
		!std::iter::once(row).chain(rules).any(|it| it.asks_a_view(self.model, entity))
	}

	/// To be called before a statement uses the rules of an operation that not every read needs.
	pub(super) fn ask(&self, entity: EntityId, operation: Operation) {
		if operation == Operation::Update
			&& let Some(e) = &self.of(entity, Scope::Nested).invalid_update
		{
			self.invalid.get_or_init(|| e.clone());
		}
	}

	/// Whether every rule asked for so far made sense. A statement built over one that did not must not run.
	pub fn check(&self) -> Result<(), Error> {
		self.invalid.get().map_or(Ok(()), |e| Err(Error::Schema(e.clone())))
	}

	pub(super) fn of(&self, entity: EntityId, scope: Scope) -> &EntityRights {
		let [root, nested] = self.entities[entity.index()].get_or_init(|| self.collect(entity));
		match scope {
			Scope::Root => root,
			Scope::Nested => nested,
		}
	}

	fn collect(&self, entity: EntityId) -> [EntityRights; 2] {
		let (mut read, mut update) = ((vec![], vec![]), (vec![], vec![]));
		let mut invalid_update = None;
		for (prefix, role) in &self.roles {
			let grants = &role.grants[entity.index()];
			let variable = |name: &str, ty| self.variables.get(&format!("{prefix}__{name}"), ty);
			let rules: Vec<OnceCell<Rule>> = grants.templates.iter().map(|_| OnceCell::new()).collect();
			let rule = |(field, grant): &(Field, Grant)| match grant {
				Grant::Always => (*field, Rule::fixed(true)),
				Grant::Template(i) => {
					let bound = rules[*i].get_or_init(|| match &grants.templates[*i] {
						Ok(it) => it.bind(self.model, &variable),
						Err(_) => Rule::fixed(false),
					});
					(*field, bound.clone())
				}
			};
			if let Some(e) = grants.read.invalid(&grants.templates) {
				self.invalid.get_or_init(|| e.clone());
			}
			invalid_update = invalid_update.or_else(|| grants.update.invalid(&grants.templates).cloned());
			for (granted, (root, through)) in [(&grants.read, &mut read), (&grants.update, &mut update)] {
				root.extend(granted.root.iter().map(rule));
				through.extend(granted.through.iter().map(rule));
			}
		}
		let entity = self.model.entity(entity);
		let of_scope = |read: &[(Field, Rule)], update: &[(Field, Rule)]| EntityRights {
			row: Rule::or(read.iter().map(|(_, rule)| rule.clone())),
			read: FieldRights::merge(entity, read),
			update: FieldRights::merge(entity, update),
			invalid_update: invalid_update.clone(),
		};
		let root = of_scope(&read.0, &update.0);
		let nested = of_scope(&[read.0, read.1].concat(), &[update.0, update.1].concat());
		[root, nested]
	}
}

impl FieldRights {
	fn merge(entity: &Entity, rules: &[(Field, Rule)]) -> Self {
		let of = |field: Field| Rule::or(rules.iter().filter(|(it, _)| *it == field).map(|(_, rule)| rule.clone()));
		let field = |name: &String| entity.field(name).map_or_else(|| Rule::fixed(false), of);
		Self {
			columns: entity.columns.iter().map(|it| field(&it.name)).collect(),
			relations: entity.relations.iter().map(|it| field(&it.name)).collect(),
		}
	}
}
