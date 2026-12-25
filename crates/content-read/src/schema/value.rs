use super::input;
use serde_json::Value;

/// What a column holds, as far as a test of it and an answer care. The database keeps an enum as a text with a check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ColumnType {
	pub kind: Kind,
	pub is_list: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
	Uuid,
	Text,
	CaseInsensitiveText,
	Enum,
	Int,
	BigInt,
	Bool,
	Timestamp,
	TimestampTz,
	Date,
	Time,
	TimeTz,
	Double,
	Numeric,
	Json,
	/// Can be read and tested for NULL, not compared.
	Other,
}

/// A value that fits the type of its column, in the text form PostgreSQL reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Scalar(String);

impl Scalar {
	pub fn as_str(&self) -> &str {
		&self.0
	}
	pub fn into_string(self) -> String {
		self.0
	}
	pub fn count(value: u32) -> Self {
		Self(value.to_string())
	}
	/// A pattern for `like` that finds the text itself, whatever characters it has.
	pub fn pattern(before: &str, text: &Self, after: &str) -> Self {
		let mut pattern = String::from(before);
		for c in text.0.chars() {
			if matches!(c, '\\' | '%' | '_') {
				pattern.push('\\');
			}
			pattern.push(c);
		}
		pattern.push_str(after);
		Self(pattern)
	}
}

impl ColumnType {
	pub(super) fn of(field: &input::Field) -> Self {
		// a length or a precision is left out, so that a longer value of the client compares as it is and is not cut
		let base = field.column_type.as_deref().map(str::to_ascii_lowercase);
		let base = base.as_deref().map(|it| it.split('(').next().unwrap_or(it)).map(|it| it.split(" collate ").next().unwrap_or(it).trim());
		let kind = match (field.ty.as_str(), base.unwrap_or_default()) {
			("Enum", _) => Kind::Enum,
			(_, "uuid") => Kind::Uuid,
			(_, "text" | "varchar" | "character varying") => Kind::Text,
			(_, "citext") => Kind::CaseInsensitiveText,
			(_, "integer" | "int" | "int4" | "smallint" | "int2") => Kind::Int,
			(_, "bigint" | "int8") => Kind::BigInt,
			(_, "boolean" | "bool") => Kind::Bool,
			(_, "timestamp" | "timestamp without time zone") => Kind::Timestamp,
			(_, "timestamptz" | "timestamp with time zone") => Kind::TimestampTz,
			(_, "date") => Kind::Date,
			(_, "time" | "time without time zone") => Kind::Time,
			(_, "timetz" | "time with time zone") => Kind::TimeTz,
			(_, "double precision" | "float8" | "real" | "float4") => Kind::Double,
			(_, "numeric" | "decimal") => Kind::Numeric,
			(_, "jsonb") => Kind::Json,
			// a domain or a type the engine does not name: it holds what the model says
			("Uuid", _) => Kind::Uuid,
			("String", _) => Kind::Text,
			("Integer", _) => Kind::Int,
			("Double", _) => Kind::Double,
			("Numeric", _) => Kind::Numeric,
			("Bool", _) => Kind::Bool,
			_ => Kind::Other,
		};
		Self { kind, is_list: field.list }
	}
}

impl Kind {
	pub fn sql(self) -> &'static str {
		match self {
			Self::Uuid => "uuid",
			Self::Text | Self::Enum | Self::Other => "text",
			Self::CaseInsensitiveText => "citext",
			Self::Int => "int",
			Self::BigInt => "bigint",
			Self::Bool => "bool",
			Self::Timestamp => "timestamp",
			Self::TimestampTz => "timestamptz",
			Self::Date => "date",
			Self::Time => "time",
			Self::TimeTz => "timetz",
			Self::Double => "float8",
			Self::Numeric => "numeric",
			Self::Json => "jsonb",
		}
	}

	pub fn is_text(self) -> bool {
		matches!(self, Self::Text | Self::CaseInsensitiveText)
	}

	/// PostgreSQL has the last word about a date or a time. A wrong one fails when the statement gets its parameters, whatever the rows are.
	/// Variables of a user come as texts whatever their type is, so a number or a yes and no may be written as one.
	pub fn parse(self, value: &Value) -> Result<Scalar, String> {
		let text = match (self, value) {
			(Self::Uuid, Value::String(it)) if is_uuid(it) => Some(it.clone()),
			// PostgreSQL has no zero byte in a text
			(Self::Text | Self::CaseInsensitiveText | Self::Enum, Value::String(it)) if !it.contains('\0') => Some(it.clone()),
			(Self::Timestamp | Self::TimestampTz | Self::Date | Self::Time | Self::TimeTz, Value::String(it))
				if !it.contains('\0') && !it.trim().is_empty() =>
			{
				Some(it.clone())
			}
			(Self::Int, Value::Number(it)) => it.as_i64().and_then(|it| i32::try_from(it).ok()).map(|it| it.to_string()),
			(Self::Int, Value::String(it)) => it.trim().parse::<i32>().ok().map(|it| it.to_string()),
			(Self::BigInt, Value::Number(it)) => it.as_i64().map(|it| it.to_string()),
			(Self::BigInt, Value::String(it)) => it.trim().parse::<i64>().ok().map(|it| it.to_string()),
			(Self::Double | Self::Numeric, Value::Number(it)) => Some(it.to_string()),
			(Self::Double | Self::Numeric, Value::String(it)) if is_decimal(it.trim()) => Some(it.trim().into()),
			(Self::Bool, Value::Bool(it)) => Some(it.to_string()),
			(Self::Bool, Value::String(it)) if matches!(it.as_str(), "true" | "false") => Some(it.clone()),
			(Self::Text | Self::CaseInsensitiveText, Value::Number(it)) => Some(it.to_string()),
			(Self::Text | Self::CaseInsensitiveText, Value::Bool(it)) => Some(it.to_string()),
			(Self::Json, it) if !has_zero_byte(it) => Some(it.to_string()),
			_ => None,
		};
		text.map(Scalar).ok_or_else(|| format!("{value} is not a value of type {}", self.sql()))
	}
}

fn has_zero_byte(value: &Value) -> bool {
	match value {
		Value::String(it) => it.contains('\0'),
		Value::Array(items) => items.iter().any(has_zero_byte),
		Value::Object(items) => items.iter().any(|(key, it)| key.contains('\0') || has_zero_byte(it)),
		Value::Null | Value::Bool(_) | Value::Number(_) => false,
	}
}

fn is_uuid(it: &str) -> bool {
	it.len() == 36 && it.bytes().enumerate().all(|(i, c)| if matches!(i, 8 | 13 | 18 | 23) { c == b'-' } else { c.is_ascii_hexdigit() })
}

fn is_decimal(it: &str) -> bool {
	fn unsigned(it: &str) -> &str {
		it.strip_prefix(['+', '-']).unwrap_or(it)
	}
	let (digits, exponent) = it.split_once(['e', 'E']).unwrap_or((it, "0"));
	let (whole, fraction) = unsigned(digits).split_once('.').unwrap_or((unsigned(digits), ""));
	let are_digits = [whole, fraction, unsigned(exponent)].iter().all(|it| it.bytes().all(|c| c.is_ascii_digit()));
	are_digits && !(whole.is_empty() && fraction.is_empty()) && !unsigned(exponent).is_empty()
}
