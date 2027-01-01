//! The part of the engine's schema JSON this crate reads.
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Deserialize)]
pub struct Schema {
	pub model: Model,
	pub acl: Acl,
	#[serde(default)]
	pub settings: Settings,
}

#[derive(Deserialize, Default)]
pub struct Settings {
	#[serde(default)]
	pub content: ContentSettings,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ContentSettings {
	pub short_date_response: bool,
	pub full_date_time_response: bool,
	pub date_time_response_format: DateTimeFormat,
}

#[derive(Deserialize, Default, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum DateTimeFormat {
	#[default]
	Legacy,
	Iso8601,
}

#[derive(Deserialize)]
pub struct Model {
	pub entities: BTreeMap<String, Entity>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entity {
	pub primary: String,
	pub table_name: String,
	pub fields: BTreeMap<String, Field>,
	#[serde(default)]
	pub unique: Vec<Unique>,
	pub view: Option<View>,
	#[serde(default)]
	pub order_by: Vec<OrderBy>,
}

#[derive(Deserialize)]
pub struct Unique {
	pub fields: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
	#[serde(default)]
	pub id_source: Vec<String>,
}

#[derive(Deserialize)]
pub struct OrderBy {
	pub path: Vec<String>,
	pub direction: Direction,
}

#[derive(Debug, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Direction {
	Asc,
	Desc,
	AscNullsFirst,
	DescNullsLast,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Field {
	#[serde(rename = "type")]
	pub ty: String,
	pub column_name: Option<String>,
	pub column_type: Option<String>,
	#[serde(default)]
	pub list: bool,
	pub target: Option<String>,
	pub owned_by: Option<String>,
	pub joining_column: Option<JoiningColumn>,
	pub joining_table: Option<JoiningTable>,
	pub order_by: Option<Vec<OrderBy>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoiningColumn {
	pub column_name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoiningTable {
	pub table_name: String,
	pub joining_column: JoiningColumn,
	pub inverse_joining_column: JoiningColumn,
}

#[derive(Deserialize)]
pub struct Acl {
	pub roles: BTreeMap<String, Role>,
}

#[derive(Deserialize)]
pub struct Role {
	#[serde(default)]
	pub inherits: Vec<String>,
	#[serde(default)]
	pub entities: BTreeMap<String, EntityPermissions>,
}

#[derive(Deserialize)]
pub struct EntityPermissions {
	#[serde(default)]
	pub predicates: BTreeMap<String, Value>,
	pub operations: Operations,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Operations {
	#[serde(default)]
	pub read: FieldPermissions,
	#[serde(default)]
	pub update: FieldPermissions,
	#[serde(default)]
	pub through: ThroughOperations,
	/// The older spelling of `through`: these operations do not hold at the root of a query.
	#[serde(default)]
	pub no_root: Vec<String>,
}

#[derive(Deserialize, Default)]
pub struct ThroughOperations {
	#[serde(default)]
	pub read: FieldPermissions,
	#[serde(default)]
	pub update: FieldPermissions,
}

pub type FieldPermissions = BTreeMap<String, Permission>;

#[derive(Deserialize)]
#[serde(untagged)]
pub enum Permission {
	Fixed(bool),
	Predicate(String),
}
