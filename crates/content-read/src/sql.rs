//! Pieces of SQL. Text comes only from literals of this crate, names only from `PhysicalName`, values only as parameters.
use crate::rights::{PhysicalName, Source};
use crate::schema::{Kind, Scalar};

#[derive(Debug, Clone, Default)]
pub struct Sql(pub(crate) Vec<Chunk>);

#[derive(Debug, Clone)]
pub enum Chunk {
	Text(&'static str),
	/// `t<n>`. Aliases are numbers, so none depends on a name in the schema or in the query.
	Alias(u32),
	/// `c<n>`, a column of a source.
	Cell(u32),
	/// `g<n>`, a rule shared by several cells of a source.
	Guard(u32),
	Name(PhysicalName),
	/// A parameter that has the type of what it is compared with. A view may give a column another type than the schema says.
	Value(String),
	/// A parameter with nothing to compare it with.
	Typed(Scalar, Kind),
	/// A source alone, or with every to-one hop taken from it. Written last, when it is known which columns are asked for.
	Source(Source),
	From(Source),
}

pub trait Piece {
	fn add_to(self, sql: &mut Sql);
}
impl Piece for &'static str {
	fn add_to(self, sql: &mut Sql) {
		sql.0.push(Chunk::Text(self));
	}
}
impl Piece for Chunk {
	fn add_to(self, sql: &mut Sql) {
		sql.0.push(self);
	}
}
impl Piece for Sql {
	fn add_to(mut self, sql: &mut Sql) {
		sql.0.append(&mut self.0);
	}
}
impl Piece for Option<Sql> {
	fn add_to(self, sql: &mut Sql) {
		if let Some(it) = self {
			it.add_to(sql);
		}
	}
}

macro_rules! sql {
	($($piece:expr),* $(,)?) => {{
		let mut sql = $crate::sql::Sql::default();
		$($crate::sql::Piece::add_to($piece, &mut sql);)*
		sql
	}};
}
pub(crate) use sql;

impl Sql {
	pub fn join(parts: impl IntoIterator<Item = Sql>, separator: &'static str) -> Self {
		let mut result = Self::default();
		for (i, part) in parts.into_iter().enumerate() {
			if i > 0 {
				separator.add_to(&mut result);
			}
			part.add_to(&mut result);
		}
		result
	}
	pub fn value(value: Scalar) -> Self {
		Self(vec![Chunk::Value(value.into_string())])
	}
	pub fn typed(value: Scalar, kind: Kind) -> Self {
		Self(vec![Chunk::Typed(value, kind)])
	}
	pub fn list(values: &[Scalar]) -> Self {
		let mut array = String::from("{");
		for (i, value) in values.iter().enumerate() {
			if i > 0 {
				array.push(',');
			}
			array.push('"');
			for c in value.as_str().chars() {
				if c == '"' || c == '\\' {
					array.push('\\');
				}
				array.push(c);
			}
			array.push('"');
		}
		array.push('}');
		Self(vec![Chunk::Value(array)])
	}
}
