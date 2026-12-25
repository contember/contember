//! Compiles a query over sources. It has no way to name a table or to see a rule.
mod compile;
mod filter;
mod query;
mod split;

pub use compile::{Field, FieldShape, Formats, LaterShape, PageShape, Shape, Translated, translate};
pub use query::Query;
pub use split::LARGEST;
