use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
	/// The schema or one of its rules cannot be used.
	Schema(String),
	/// The query is wrong. Names only what the client sent.
	Query(String),
}

impl fmt::Display for Error {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		match self {
			Self::Schema(message) => write!(f, "schema: {message}"),
			Self::Query(message) => write!(f, "query: {message}"),
		}
	}
}

impl std::error::Error for Error {}
