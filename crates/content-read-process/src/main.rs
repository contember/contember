//! `content-read [socket]`: answers every line it reads, from the socket or from standard input.
//!
//! - `{ "load": { "name", "schema" } }` keeps a schema under a name, e.g. its hash. Answers `{ "loaded": <name> }`.
//! - `{ "translate": { "schema": <name>, "databaseSchema", "roles", "variables", "query" } }` answers `{ "sql", "parameters", "shape", "later" }`.
//! - Whatever goes wrong answers `{ "error": <message> }`; the connection goes on.
use contember_content_read::{LARGEST, Schema, Shortcuts, Translated};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::os::unix::net::UnixListener;
use std::sync::{Arc, PoisonError, RwLock};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Request<'m> {
	Load {
		name: String,
		#[serde(borrow)]
		schema: &'m RawValue,
	},
	#[serde(rename_all = "camelCase")]
	Translate {
		schema: String,
		database_schema: String,
		roles: Vec<String>,
		#[serde(default)]
		variables: Map<String, Value>,
		#[serde(borrow)]
		query: &'m RawValue,
		/// Rules in full, for a comparison of the answers.
		#[serde(default)]
		is_longhand: bool,
		/// How many relations one statement may read.
		largest: Option<usize>,
	},
}

#[derive(Serialize)]
#[serde(untagged)]
enum Response {
	Loaded { loaded: String },
	Translated(Translated),
	Error { error: String },
}

type Schemas = Arc<RwLock<HashMap<String, Arc<Schema>>>>;

fn answer(schemas: &Schemas, line: &[u8]) -> Result<Response, String> {
	match serde_json::from_slice(line).map_err(|e| format!("not a message: {e}"))? {
		Request::Load { name, schema } => {
			let schema = Schema::parse(schema.get()).map_err(|e| e.to_string())?;
			schemas.write().unwrap_or_else(PoisonError::into_inner).insert(name.clone(), Arc::new(schema));
			Ok(Response::Loaded { loaded: name })
		}
		Request::Translate { schema, database_schema, roles, variables, query, is_longhand, largest } => {
			let found = schemas.read().unwrap_or_else(PoisonError::into_inner).get(&schema).cloned();
			let schema = found.ok_or_else(|| format!("schema {schema} is not loaded"))?;
			let session = schema.session(&database_schema, &roles, variables).with_largest(largest.unwrap_or(LARGEST));
			let session = if is_longhand { session.with_shortcuts(Shortcuts { inherited: false, shared: false }) } else { session };
			session.translate(query.get()).map(Response::Translated).map_err(|e| e.to_string())
		}
	}
}

fn serve(schemas: &Schemas, input: impl BufRead, output: impl Write) -> std::io::Result<()> {
	let mut output = BufWriter::new(output);
	for line in input.split(b'\n') {
		let response = answer(schemas, &line?).unwrap_or_else(|error| Response::Error { error });
		serde_json::to_writer(&mut output, &response)?;
		output.write_all(b"\n")?;
		output.flush()?;
	}
	Ok(())
}

fn main() -> std::io::Result<()> {
	let schemas = Schemas::default();
	let Some(path) = std::env::args().nth(1) else {
		return serve(&schemas, std::io::stdin().lock(), std::io::stdout().lock());
	};
	for stream in UnixListener::bind(path)?.incoming() {
		let stream = match stream {
			Ok(it) => it,
			Err(e) => {
				// the others are still served; a moment, so that a lack of file descriptors does not spin
				eprintln!("a connection was not accepted: {e}");
				std::thread::sleep(std::time::Duration::from_millis(100));
				continue;
			}
		};
		let schemas = schemas.clone();
		std::thread::spawn(move || {
			// a client that hangs up ends its thread
			let _ = stream.try_clone().and_then(|input| serve(&schemas, BufReader::new(input), stream));
		});
	}
	Ok(())
}
