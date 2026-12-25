//! `time <schema.json> <requests.json> <repeats>`: how long the parts of a translation take inside the process, medians in microseconds.
//! Requests: `[{ "name", "databaseSchema", "roles", "variables", "query" }]`.
use contember_content_read::Schema;
use serde_json::Value;
use std::error::Error;
use std::hint::black_box;
use std::time::Instant;

fn median<T>(repeats: usize, mut run: impl FnMut() -> T) -> f64 {
	let mut times: Vec<f64> = (0..repeats)
		.map(|_| {
			let start = Instant::now();
			black_box(run());
			start.elapsed().as_secs_f64() * 1e6
		})
		.collect();
	times.sort_by(f64::total_cmp);
	times[times.len() / 2]
}

fn main() -> Result<(), Box<dyn Error>> {
	let args: Vec<String> = std::env::args().collect();
	let [_, schema, requests, repeats] = args.as_slice() else { return Err("time <schema.json> <requests.json> <repeats>".into()) };
	let (json, repeats) = (std::fs::read_to_string(schema)?, repeats.parse()?);
	println!("schema: {:.0} us for {} kB", median(20, || Schema::parse(&json).map_err(|e| e.to_string())), json.len() / 1000);
	let schema = Schema::parse(&json)?;
	println!("| query | first of a user | next of the same user | kB of SQL |");
	for it in serde_json::from_str::<Vec<Value>>(&std::fs::read_to_string(requests)?)? {
		let database_schema = it["databaseSchema"].as_str().unwrap_or("public");
		let roles: Vec<String> = serde_json::from_value(it["roles"].clone())?;
		let variables = it["variables"].as_object().cloned().unwrap_or_default();
		let session = || schema.session(database_schema, &roles, variables.clone());
		let (kept, query) = (session(), it["query"].to_string());
		let size = kept.translate(&query)?.sql.len();
		let (first, next) = (median(repeats, || session().translate(&query)), median(repeats, || kept.translate(&query)));
		println!("| {} | {first:.0} | {next:.0} | {:.1} |", it["name"].as_str().unwrap_or_default(), size as f64 / 1000.0);
	}
	Ok(())
}
