//! Tauri command surface, grouped by concern. Each submodule owns the
//! commands for one area so new feature areas (preview, git, search) can be
//! added as siblings without growing a single file.

pub mod edit;
pub mod fs;
pub mod locations;
pub mod preview;
pub mod system;
