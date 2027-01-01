//! Model, rights, variables and one read query in; one SQL statement with parameters and the shape of its rows out.
//!
//! - `schema`: what exists. Names of tables stay out of the model.
//! - `rights`: what a role sees of it. Hands out sources, the only things a query can be compiled over.
//! - `translator`: the query. Knows neither tables nor rules.
//!
//! # Known limitations
//!
//! The id of a view with `idSource` is a hash of those columns, the same one the TypeScript engine makes. It comes with every row, so a schema should
//! let whoever reads the row read its `idSource` too.
#![forbid(unsafe_code)]

mod error;
mod logic;
mod rights;
mod schema;
mod sql;
mod translator;

pub use error::Error;
pub use rights::Shortcuts;
pub use translator::{Field, FieldShape, LARGEST, LaterShape, PageShape, Shape, Translated};

use rights::{Policy, Rights};
use schema::Model;
use serde_json::Value;
use translator::Formats;

/// A parsed schema. Rules are read and checked here, once, whatever the variables of a user are.
pub struct Schema {
	model: Model,
	policy: Policy,
	formats: Formats,
}

impl Schema {
	/// Takes the schema as the engine stores it: `model`, `acl` and `settings`.
	pub fn parse(json: &str) -> Result<Self, Error> {
		let input: schema::input::Schema = serde_json::from_str(json).map_err(|e| Error::Schema(e.to_string()))?;
		let model = Model::parse(&input.model)?;
		let policy = Policy::parse(&model, &input)?;
		Ok(Self { model, policy, formats: Formats::of(&input.settings.content) })
	}

	/// What one user of these roles may read. `variables` as the engine resolves them: `<role>__<name>` to a condition.
	/// The host gives only variables that have a value. A test of another one takes the answer that lets the fewest rows through. `never` is a value.
	pub fn session<'a>(&'a self, database_schema: &'a str, roles: &[String], variables: serde_json::Map<String, Value>) -> Session<'a> {
		Session {
			schema: self,
			database_schema,
			rights: Rights::new(&self.model, &self.policy, roles, variables),
			shortcuts: Shortcuts::default(),
			largest: LARGEST,
		}
	}
}

pub struct Session<'a> {
	schema: &'a Schema,
	database_schema: &'a str,
	rights: Rights<'a>,
	shortcuts: Shortcuts,
	largest: usize,
}

impl Session<'_> {
	/// Rules written out in full, to compare the answers with.
	pub fn with_shortcuts(mut self, shortcuts: Shortcuts) -> Self {
		self.shortcuts = shortcuts;
		self
	}

	/// How many relations one statement may read, `LARGEST` if not said.
	pub fn with_largest(mut self, relations: usize) -> Self {
		self.largest = relations;
		self
	}

	/// The query is taken as text, because its parser refuses nesting that would overflow the stack further on.
	pub fn translate(&self, query: &str) -> Result<Translated, Error> {
		self.translate_json(&serde_json::from_str(query).map_err(|e| Error::Query(e.to_string()))?)
	}

	fn translate_json(&self, query: &Value) -> Result<Translated, Error> {
		let (query, later) = translator::Query::parse(&self.schema.model, query, self.largest, &|it| self.rights.comes_once(it))?;
		let statement = self.rights.statement(self.database_schema, self.shortcuts);
		let translated = translator::translate(&self.schema.model, self.schema.formats, statement, (&query, later))?;
		self.rights.check()?;
		// what is wrong in a later part is said now, not after the first statement ran
		for it in &translated.later {
			let mut query: Value = serde_json::from_str(it).map_err(|e| Error::Query(e.to_string()))?;
			query["ids"] = Value::Array(vec![]);
			self.translate_json(&query)?;
		}
		Ok(translated)
	}
}
