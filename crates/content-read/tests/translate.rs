#![allow(clippy::unwrap_used, clippy::expect_used)]
use contember_content_read::{FieldShape, Schema, Shape, Shortcuts, Translated};
use serde_json::{Map, Value, json};

const ME: &str = "00000000-0000-0000-0000-000000000001";

fn translate(roles: &[&str], variables: Value, query: Value) -> Result<Translated, String> {
	let schema = Schema::parse(include_str!("blog.json")).expect("the schema is valid");
	let roles: Vec<String> = roles.iter().map(ToString::to_string).collect();
	let variables: Map<String, Value> = serde_json::from_value(variables).unwrap();
	schema.session("stage_live", &roles, variables).translate(&query.to_string()).map_err(|e| e.to_string())
}
fn as_me(query: Value) -> Result<Translated, String> {
	translate(&["reader"], json!({ "reader__me": { "in": [ME] } }), query)
}

#[test]
fn values_of_the_client_are_parameters() {
	let quoted = "x'); drop table article; --";
	let it = as_me(
		json!({ "operation": "list", "entity": "Article", "args": { "filter": { "title": { "eq": quoted } } }, "fields": [{ "name": "title" }] }),
	)
	.unwrap();
	assert!(!it.sql.contains("drop table"));
	assert!(it.parameters.iter().any(|it| it == quoted));
}

#[test]
fn a_cell_under_its_own_rule_is_read_through_that_rule() {
	let query = json!({ "operation": "list", "entity": "Article", "fields": [{ "name": "draftNote" }] });
	let mine = as_me(query.clone()).unwrap();
	assert!(mine.parameters.iter().any(|it| it.contains(ME)));
	// without the variable the rule holds for nobody, so the column is not read at all
	assert!(!translate(&["reader"], json!({}), query).unwrap().sql.contains("draft_note"));
}

#[test]
fn an_empty_variable_is_a_condition_and_a_missing_one_is_not() {
	let mut schema: Value = serde_json::from_str(include_str!("blog.json")).unwrap();
	schema["acl"]["roles"]["reader"]["entities"]["Author"] =
		json!({ "predicates": { "others": { "not": { "id": "me" } } }, "operations": { "read": { "id": "others" } } });
	let schema = Schema::parse(&schema.to_string()).unwrap();
	let sql = |variables: Value| {
		let query = json!({ "operation": "list", "entity": "Author", "fields": [{ "name": "id" }] });
		schema.session("s", &["reader".to_string()], serde_json::from_value(variables).unwrap()).translate(&query.to_string()).unwrap().sql
	};
	// nobody is me, so everybody is another one
	assert!(!sql(json!({ "reader__me": { "never": true } })).contains("where"));
	assert!(sql(json!({})).contains("where false"));
}

#[test]
fn what_no_role_may_read_is_not_in_the_statement() {
	let list = |entity: &str, field: &str| json!({ "operation": "list", "entity": entity, "fields": [{ "name": field }] });
	assert!(!as_me(list("Author", "email")).unwrap().sql.contains("email"));
	// readable only over a relation
	assert!(as_me(list("Comment", "text")).unwrap().sql.contains("where false"));
	assert!(translate(&["stranger"], json!({}), list("Article", "title")).unwrap().sql.contains("where false"));
}

#[test]
fn what_does_not_exist_is_refused() {
	for query in [
		json!({ "operation": "list", "entity": "Nothing", "fields": [{ "name": "id" }] }),
		json!({ "operation": "list", "entity": "Article", "fields": [{ "name": "nothing" }] }),
		json!({ "operation": "list", "entity": "Article", "args": { "filter": { "title": { "resembles": "x" } } }, "fields": [{ "name": "title" }] }),
	] {
		assert!(as_me(query.clone()).is_err(), "{query}");
	}
}

#[test]
fn a_query_too_deep_for_the_stack_is_refused() {
	let schema = Schema::parse(include_str!("blog.json")).unwrap();
	let filter = format!("{}{{}}{}", r#"{"not":"#.repeat(100_000), "}".repeat(100_000));
	let query = format!(r#"{{"operation":"list","entity":"Article","args":{{"filter":{filter}}},"fields":[]}}"#);
	assert!(schema.session("stage_live", &["reader".to_string()], Map::new()).translate(&query).is_err());
}

fn articles(args: Value, fields: Value) -> Value {
	json!({ "operation": "list", "entity": "Article", "args": args, "fields": fields })
}

#[test]
fn a_condition_that_asks_for_nothing_is_as_if_it_was_not_written() {
	let plain = as_me(articles(json!({}), json!([{ "name": "title" }]))).unwrap().sql;
	for filter in [
		json!({}),
		json!({ "title": null }),
		json!({ "title": {} }),
		json!({ "title": { "eq": null } }),
		json!({ "or": [] }),
		json!({ "not": { "and": [{}, { "author": {} }, null] } }),
	] {
		assert_eq!(as_me(articles(json!({ "filter": filter }), json!([{ "name": "title" }]))).unwrap().sql, plain, "{filter}");
	}
	// a list still has to have a row
	assert!(as_me(articles(json!({ "filter": { "comments": {} } }), json!([{ "name": "title" }]))).unwrap().sql.contains("exists"));
	// nothing is in an empty list, and an `or` of that and of nothing asks for nothing
	let sql = |filter: Value| as_me(articles(json!({ "filter": filter }), json!([{ "name": "title" }]))).unwrap().sql;
	assert!(sql(json!({ "author": { "name": { "in": [] } } })).contains("where false"));
	assert_eq!(sql(json!({ "or": [{ "author": { "name": { "in": [] } } }, {}] })), plain);
	assert!(sql(json!({ "or": [{ "author": { "name": { "in": [] } } }, null] })).contains("where (false)"));
}

#[test]
fn an_operator_has_to_fit_the_type() {
	let ask = |filter: Value| as_me(articles(json!({ "filter": filter }), json!([{ "name": "title" }])));
	for filter in [
		json!({ "title": { "containsCI": "a" } }),
		json!({ "tags": { "includes": "a" } }),
		json!({ "tags": { "minLength": 2 } }),
		json!({ "extra": { "includes": { "a": [1] } } }),
		json!({ "publishedAt": { "gte": "2024-01-01" } }),
	] {
		assert!(ask(filter.clone()).is_ok(), "{filter}");
	}
	for filter in [
		json!({ "title": { "includes": "a" } }),
		json!({ "tags": { "eq": "a" } }),
		json!({ "extra": { "eq": 1 } }),
		json!({ "id": { "contains": "a" } }),
		json!({ "isPublished": { "minLength": 1 } }),
		json!({ "publishedAt": { "gte": " " } }),
		json!({ "title": { "eq": "a", "contains": "b" } }),
	] {
		assert!(ask(filter.clone()).is_err(), "{filter}");
	}
}

#[test]
fn a_search_finds_the_characters_of_a_pattern() {
	let it = as_me(articles(json!({ "filter": { "title": { "startsWith": "5%_\\" } } }), json!([{ "name": "title" }]))).unwrap();
	assert!(it.parameters.contains(&r"5\%\_\\%".to_string()), "{:?}", it.parameters);
}

#[test]
fn one_row_is_picked_only_by_a_unique_key() {
	let get = |by: Value| as_me(json!({ "operation": "get", "entity": "Article", "args": { "by": by }, "fields": [{ "name": "title" }] }));
	assert!(get(json!({ "slug": "a" })).is_ok());
	assert!(get(json!({ "comments": { "id": ME } })).is_ok());
	assert!(get(json!({ "title": "a" })).is_err());
	assert!(get(json!({ "slug": null })).is_err());
	assert!(get(json!({ "comments": { "text": "a" } })).is_err());
	let comment = |by: Value| as_me(articles(json!({}), json!([{ "name": "comments", "args": { "by": by }, "fields": [{ "name": "text" }] }])));
	assert!(matches!(&comment(json!({ "text": "a" })).unwrap().shape, Shape::Row(fields) if matches!(fields[0].value, FieldShape::One(_))));
	assert!(comment(json!({ "article": { "id": ME } })).is_err());
}

#[test]
fn a_client_that_asks_for_no_order_gets_the_one_of_the_schema() {
	let order = |args: Value| as_me(articles(args, json!([{ "name": "comments", "fields": [{ "name": "text" }] }]))).unwrap().sql;
	assert!(order(json!({})).contains("desc nulls last, "));
	assert_eq!(order(json!({})), order(json!({ "orderBy": [{ "author": { "name": "asc" } }] })));
	assert_eq!(order(json!({})), order(json!({ "orderBy": [{ "_random": false }] })));
	assert!(order(json!({ "orderBy": [{ "_random": true }] })).contains("order by random(), "));
}

#[test]
fn flags_say_what_the_role_may_do() {
	let meta = json!([{ "name": "_meta", "fields": [
		{ "name": "id", "fields": [{ "name": "readable" }] },
		{ "name": "title", "fields": [{ "name": "readable" }, { "name": "updatable" }] },
		{ "name": "slug", "fields": [{ "name": "updatable" }] },
	] }]);
	let it = as_me(articles(json!({}), meta)).unwrap();
	// the row is there, so a flag is true, false or decided by its rule, never unknown
	assert!(
		it.sql.contains("json_build_array(null, json_build_array(") && it.sql.contains(" is true) as ") && it.sql.contains("false as "),
		"{}",
		it.sql
	);
}

#[test]
fn a_page_counts_what_its_filter_and_the_rules_let_through() {
	let page = |total: bool, fields: Value| {
		as_me(json!({ "operation": "page", "entity": "Article", "args": { "limit": 2 }, "total": total, "fields": fields })).unwrap().sql
	};
	let both = page(true, json!([{ "name": "title" }]));
	let (total, rows) = both.split_once("array(select").unwrap();
	assert!(total.contains("count(*)") && total.contains("is_published") && rows.contains("is_published") && rows.contains(" limit "));
	assert!(!page(true, Value::Null).contains("order by"));
	assert!(!page(false, json!([{ "name": "title" }])).contains("count("));
}

#[test]
fn a_row_of_more_fields_than_a_function_takes_comes_in_parts() {
	let fields: Vec<Value> = (0..250).map(|i| json!({ "name": "title", "alias": format!("a{i}") })).collect();
	let it = as_me(articles(json!({}), json!(fields))).unwrap();
	assert_eq!(it.sql.matches("json_build_array(").count(), 4);
}

#[test]
fn an_id_of_a_view_is_made_of_its_sources() {
	let it = as_me(json!({ "operation": "list", "entity": "ArticleStats", "fields": [{ "name": "id" }, { "name": "day" }] })).unwrap();
	assert!(it.sql.contains("md5(") && it.sql.contains("null::date"), "{}", it.sql);
}

#[test]
fn a_list_without_rows_answers_like_one_row_of_nulls() {
	let exists = |filter: Value| {
		as_me(articles(json!({ "filter": { "comments": filter } }), json!([{ "name": "title" }]))).unwrap().sql.matches("exists (").count()
	};
	assert_eq!(exists(json!({ "id": { "isNull": true } })), 2);
	assert_eq!(exists(json!({ "or": [{ "id": { "isNull": true } }, { "text": { "eq": "a" } }] })), 2);
	assert_eq!(exists(json!({ "id": { "isNull": true }, "text": { "eq": "a" } })), 1);
	assert_eq!(exists(json!({ "id": { "isNull": false } })), 1);
	assert_eq!(exists(json!({ "id": { "null": true } })), 1);
	// without a word about NULL there has to be a row
	assert_eq!(exists(json!({ "text": { "notIn": [] } })), 1);
}

#[test]
fn a_rule_that_says_nonsense_stops_only_the_reads_that_need_it() {
	let mut schema: Value = serde_json::from_str(include_str!("blog.json")).unwrap();
	schema["acl"]["roles"]["reader"]["entities"]["Article"]["predicates"]["own"] = json!({ "title": { "gte": "a", "lte": "b" } });
	let schema = Schema::parse(&schema.to_string()).unwrap();
	let read = |entity: &str| {
		let query = json!({ "operation": "list", "entity": entity, "fields": [{ "name": "id" }] });
		schema.session("stage_live", &["reader".to_string()], Map::new()).translate(&query.to_string()).map_err(|e| e.to_string())
	};
	assert!(read("Author").is_ok());
	assert!(read("Article").unwrap_err().contains("only one operator"));
}

#[test]
fn a_rule_for_updates_that_says_nonsense_stops_only_who_asks_about_updates() {
	let mut schema: Value = serde_json::from_str(include_str!("blog.json")).unwrap();
	let article = &mut schema["acl"]["roles"]["reader"]["entities"]["Article"];
	article["predicates"]["broken"] = json!({ "title": { "gte": "a", "lte": "b" } });
	article["operations"]["update"] = json!({ "title": "broken" });
	let read = |meta: &str| {
		let fields = json!([{ "name": "title" }, { "name": "_meta", "fields": [{ "name": "title", "fields": [{ "name": meta }] }] }]);
		read_by(&schema, &["reader"], 64, &json!({ "operation": "list", "entity": "Article", "fields": fields }))
	};
	assert!(read("readable").is_ok());
	assert!(read("updatable").unwrap_err().contains("only one operator"));
}

/// Below `comments` of `article` of `comments`, so on the third level, are `width` relations.
fn deep(alias: &str, width: usize) -> Value {
	let last: Vec<Value> = (0..width).map(|i| json!({ "name": "article", "alias": format!("a{i}"), "fields": [{ "name": "title" }] })).collect();
	json!({ "name": "comments", "alias": alias, "fields": [{ "name": "article", "fields": [{ "name": "comments", "fields": last }] }] })
}
fn read_by(schema: &Value, roles: &[&str], largest: usize, query: &Value) -> Result<Translated, String> {
	let roles: Vec<String> = roles.iter().map(ToString::to_string).collect();
	let schema = Schema::parse(&schema.to_string()).unwrap();
	schema.session("stage_live", &roles, Map::new()).with_largest(largest).translate(&query.to_string()).map_err(|e| e.to_string())
}

#[test]
fn a_read_of_many_relations_leaves_the_deep_ones_for_later() {
	let blog: Value = serde_json::from_str(include_str!("blog.json")).unwrap();
	let read = |query: &Value| read_by(&blog, &["reader"], 4, query);
	let query = articles(json!({}), json!([deep("a", 2), deep("b", 2)]));
	assert!(as_me(query.clone()).unwrap().later.is_empty());
	let first = read(&query).unwrap();
	// both places ask the same
	assert_eq!(first.later.len(), 1);
	let mut later: Value = serde_json::from_str(&first.later[0]).unwrap();
	later["ids"] = json!([ME]);
	let rows = read(&later).unwrap();
	// a comment is readable only over a relation, and a relation led here
	assert!(matches!(rows.shape, Shape::Rows(_)) && !rows.sql.contains("where false"));
	assert!(as_me(json!({ "operation": "list", "entity": "Comment", "ids": [ME], "fields": [] })).is_err());
	later["args"] = json!({ "limit": 0 });
	assert!(read(&later).is_err());
	// one more statement costs more than two relations
	assert!(read(&articles(json!({}), json!([deep("a", 1), deep("b", 1)]))).unwrap().later.is_empty());
}

#[test]
fn what_is_wrong_deep_in_a_read_is_said_before_its_first_statement() {
	let blog: Value = serde_json::from_str(include_str!("blog.json")).unwrap();
	let mut wrong = deep("a", 3);
	wrong["fields"][0]["fields"][0]["fields"][0]["fields"][0]["name"] = json!("nothing");
	assert!(read_by(&blog, &["reader"], 4, &articles(json!({}), json!([wrong]))).unwrap_err().contains("nothing"));
}

#[test]
fn a_row_an_id_does_not_name_is_not_left_for_later() {
	let is_split = |schema: &Value| {
		let person = json!({ "name": "person", "fields": [{ "name": "name" }] });
		let last = json!([person, { "name": "person", "alias": "b", "fields": [] }, { "name": "person", "alias": "c", "fields": [] }]);
		let query = json!({ "operation": "list", "entity": "Card", "fields": [{ "name": "person", "fields": [{ "name": "card", "fields": [{ "name": "person", "fields": [{ "name": "card", "fields": last }] }] }] }] });
		!read_by(schema, &["guest"], 2, &query).unwrap().later.is_empty()
	};
	// the rule of a person goes over a view
	let mut schema = people();
	assert!(!is_split(&schema));
	let entities = &mut schema["acl"]["roles"]["guest"]["entities"];
	entities["Person"]["predicates"]["stats"] = json!({ "name": { "eq": "a" } });
	entities["Card"]["predicates"]["stats"] = json!({ "number": { "eq": 1 } });
	assert!(is_split(&schema));
	// an id that may come back in another form
	for entity in ["Person", "Card"] {
		schema["model"]["entities"][entity]["fields"]["id"] = json!({ "type": "Numeric", "columnName": "id", "columnType": "numeric" });
	}
	assert!(!is_split(&schema));
}

/// A person with a view of one row or more, readable by what the view says.
fn people() -> Value {
	let id = json!({ "type": "Uuid", "columnName": "id", "columnType": "uuid" });
	let of_person = |more: Value| {
		let mut fields = json!({ "id": id, "person": { "type": "OneHasOne", "target": "Person", "joiningColumn": { "columnName": "person_id" } } });
		fields.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
		fields
	};
	json!({
		"model": { "entities": {
			"Person": { "primary": "id", "tableName": "person", "fields": {
				"id": id,
				"name": { "type": "String", "columnName": "name", "columnType": "text COLLATE \"C\"" },
				"country": { "type": "String", "columnName": "country", "columnType": "char(2)" },
				"stats": { "type": "OneHasOne", "target": "Stats", "ownedBy": "person" },
				"card": { "type": "OneHasOne", "target": "Card", "ownedBy": "person" },
			} },
			"Stats": { "primary": "id", "tableName": "stats", "view": { "sql": "" }, "fields": of_person(json!({
				"label": { "type": "String", "columnName": "label", "columnType": "text" },
				"public": { "type": "Bool", "columnName": "public", "columnType": "boolean" },
			})) },
			"Card": { "primary": "id", "tableName": "card", "fields": of_person(json!({
				"number": { "type": "Integer", "columnName": "number", "columnType": "integer" },
				"price": { "type": "Numeric", "columnName": "price", "columnType": "numeric(10, 2)" },
			})) },
		} },
		"acl": { "roles": { "guest": { "entities": {
			"Person": { "predicates": { "stats": { "stats": { "public": { "eq": true } } } }, "operations": { "read": { "id": "stats", "name": "stats", "stats": "stats", "card": "stats" } } },
			"Stats": { "predicates": { "public": { "public": { "eq": true } } }, "operations": { "read": { "id": "public", "label": "public", "public": "public", "person": "public" } } },
			"Card": { "predicates": {
				"stats": { "person": { "stats": { "public": { "eq": true }, "label": { "eq": "x" } } } },
				"mine": { "number": "mine" },
			}, "operations": { "read": { "id": "stats", "person": "stats", "number": "mine" } } },
		} } } },
	})
}
fn as_guest(schema: &Value, variables: Value, shortcuts: Shortcuts, query: Value) -> Result<Translated, String> {
	let schema = Schema::parse(&schema.to_string()).unwrap();
	let variables: Map<String, Value> = serde_json::from_value(variables).unwrap();
	schema.session("s", &["guest".to_string()], variables).with_shortcuts(shortcuts).translate(&query.to_string()).map_err(|e| e.to_string())
}

#[test]
fn a_rule_about_some_row_of_a_view_does_not_stand_for_a_rule_of_another() {
	let read = |relation: &str, fields: Value, inherited: bool| {
		let query = json!({ "operation": "list", "entity": "Person", "fields": [{ "name": relation, "fields": fields }] });
		as_guest(&people(), json!({}), Shortcuts { inherited, shared: true }, query).unwrap().sql
	};
	for (relation, field) in [("stats", "label"), ("card", "id")] {
		assert_eq!(read(relation, json!([{ "name": field }]), true), read(relation, json!([{ "name": field }]), false), "{relation}");
	}
	let back = json!([{ "name": "person", "fields": [{ "name": "name" }] }]);
	assert_eq!(read("stats", back.clone(), true), read("stats", back, false));
}

#[test]
fn a_view_is_asked_only_for_what_is_needed() {
	// whether a row is there is known without its id, a view may have none
	let query = json!({ "operation": "count", "entity": "Person", "args": { "filter": { "stats": { "not": { "label": { "eq": "a" } } } } } });
	let sql = as_guest(&people(), json!({}), Shortcuts::default(), query).unwrap().sql;
	let (_, source) = sql.split_once(") t0 left join (select ").unwrap();
	assert!(sql.contains(" is not null") && !source.split_once("\"stats\"").unwrap().0.contains("\"id\""), "{sql}");
	// nothing is computed behind a link the role never reads
	let mut schema = people();
	schema["acl"]["roles"]["guest"]["entities"]["Person"]["operations"]["read"].as_object_mut().unwrap().remove("stats");
	let query = json!({ "operation": "list", "entity": "Person", "args": { "filter": { "stats": { "label": { "eq": "a" } } } }, "fields": [{ "name": "stats", "fields": [{ "name": "label" }] }] });
	let it = as_guest(&schema, json!({}), Shortcuts::default(), query).unwrap().sql;
	assert!(!it.contains("\"label\""), "{it}");
}

#[test]
fn a_rule_for_a_relation_replaces_the_older_spelling_of_it() {
	let sql = |through: Value| {
		let mut schema: Value = serde_json::from_str(include_str!("blog.json")).unwrap();
		schema["acl"]["roles"]["reader"]["entities"]["Comment"] = json!({
			"predicates": { "kind": { "text": { "eq": "kind" } } },
			"operations": { "read": { "id": true, "text": true, "article": true }, "noRoot": ["read"], "through": { "read": through } },
		});
		let query = articles(json!({}), json!([{ "name": "comments", "fields": [{ "name": "text" }] }]));
		as_reader(&schema, query).unwrap()
	};
	assert!(!sql(json!({})).parameters.contains(&"kind".to_string()));
	assert!(sql(json!({ "text": "kind" })).parameters.contains(&"kind".to_string()));
	assert!(sql(json!({ "text": false })).sql.contains("null::text"));
}
fn as_reader(schema: &Value, query: Value) -> Result<Translated, String> {
	Schema::parse(&schema.to_string())
		.unwrap()
		.session("s", &["reader".to_string()], Map::new())
		.translate(&query.to_string())
		.map_err(|e| e.to_string())
}

#[test]
fn a_value_is_read_in_the_forms_the_engine_takes() {
	let list =
		|entity: &str, filter: Value, fields: Value| json!({ "operation": "list", "entity": entity, "args": { "filter": filter }, "fields": fields });
	let ask = |variables: Value, query: Value| as_guest(&people(), variables, Shortcuts::default(), query);
	// a variable is a text, also for an integer
	let number = json!([{ "name": "number" }]);
	for value in [json!("7"), json!(7)] {
		let it = ask(json!({ "guest__mine": { "in": [value] } }), list("Card", json!({}), number.clone())).unwrap();
		assert!(it.sql.contains("\"number\"") && it.parameters.contains(&r#"{"7"}"#.to_string()), "{} {:?}", it.sql, it.parameters);
	}
	assert!(!ask(json!({ "guest__mine": { "in": ["seven"] } }), list("Card", json!({}), number)).unwrap().sql.contains("\"number\""));
	for (price, is_valid) in [
		("1e3", true),
		("+5", true),
		(".5", true),
		("5.", true),
		("-1.5E-2", true),
		("", false),
		(".", false),
		("1e", false),
		("+-1", false),
		("NaN", false),
	] {
		assert_eq!(ask(json!({}), list("Card", json!({ "price": { "gte": price } }), json!([]))).is_ok(), is_valid, "{price}");
	}
	// every digit of a number
	let it = ask(json!({}), list("Card", json!({ "price": { "eq": 9_163.453_718_085_519 } }), json!([]))).unwrap();
	assert!(it.parameters.contains(&"9163.453718085519".to_string()), "{:?}", it.parameters);
	// types the engine does not name
	for filter in [json!({ "country": { "eq": "CZ" } }), json!({ "name": { "contains": "a" } })] {
		assert!(ask(json!({}), list("Person", filter.clone(), json!([]))).is_ok(), "{filter}");
	}
}

#[test]
fn an_argument_that_would_be_ignored_is_refused() {
	for query in [
		articles(json!({}), json!([{ "name": "title", "args": { "limit": 1 } }])),
		articles(json!({}), json!([{ "name": "title", "args": { "filter": {} } }])),
		articles(
			json!({}),
			json!([{ "name": "_meta", "fields": [{ "name": "title", "args": { "offset": 1 }, "fields": [{ "name": "readable" }] }] }]),
		),
		json!({ "operation": "get", "entity": "Article", "args": { "by": { "id": ME }, "offset": 1 }, "fields": [{ "name": "title" }] }),
	] {
		assert!(as_me(query.clone()).is_err(), "{query}");
	}
	assert!(
		as_me(articles(json!({ "orderBy": [{ "author": { "_random": true } }] }), json!([{ "name": "title" }]))).unwrap().sql.contains("random()")
	);
}
