//! `new ContentRead(schemaJson).translate(databaseSchema, roles, variablesJson, queryJson)`.
//!
//! `catch_unwind` makes a panic an exception. Without it one would end the whole process of the server.
use contember_content_read::{Error, LARGEST, Schema};
use napi_derive::napi;

#[napi]
pub struct ContentRead(Schema);

#[napi(object)]
pub struct Translation {
	pub sql: String,
	pub parameters: Vec<String>,
	/// JSON
	pub shape: String,
	/// Queries as JSON, each without its `ids`.
	pub later: Vec<String>,
}

fn refused(error: &Error) -> napi::Error {
	napi::Error::from_reason(error.to_string())
}
fn malformed(error: &serde_json::Error) -> napi::Error {
	napi::Error::from_reason(error.to_string())
}

#[napi]
impl ContentRead {
	#[napi(constructor, catch_unwind)]
	#[allow(clippy::needless_pass_by_value)]
	pub fn new(schema: String) -> napi::Result<Self> {
		Schema::parse(&schema).map(Self).map_err(|e| refused(&e))
	}

	#[napi(catch_unwind)]
	#[allow(clippy::needless_pass_by_value)]
	pub fn translate(
		&self,
		database_schema: String,
		roles: Vec<String>,
		variables: String,
		query: String,
		largest: Option<u32>,
	) -> napi::Result<Translation> {
		let variables = serde_json::from_str(&variables).map_err(|e| malformed(&e))?;
		let session = self.0.session(&database_schema, &roles, variables).with_largest(largest.map_or(LARGEST, |it| it as usize));
		let it = session.translate(&query).map_err(|e| refused(&e))?;
		Ok(Translation {
			sql: it.sql,
			parameters: it.parameters,
			shape: serde_json::to_string(&it.shape).map_err(|e| malformed(&e))?,
			later: it.later,
		})
	}
}
