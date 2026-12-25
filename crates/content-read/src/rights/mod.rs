//! What a role sees. The only module that knows names of tables and columns; everything it hands out is a guarded `Source`.
mod grants;
mod known;
mod physical;
mod raw;
mod rule;
mod source;

pub use grants::{Operation, Policy, Rights};
pub use physical::PhysicalName;
pub use source::{Hint, Related, Source, Statement};

/// What may be left out of a statement because it would say nothing new. Separate, so that the answers with and without can be compared.
#[derive(Debug, Clone, Copy)]
pub struct Shortcuts {
	/// Leave out of a rule what the way to the row already enforces.
	pub inherited: bool,
	/// Compute a rule shared by several cells once per row.
	pub shared: bool,
}

impl Default for Shortcuts {
	fn default() -> Self {
		Self { inherited: true, shared: true }
	}
}
