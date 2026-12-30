//! Explicit private Windows WebView development rehearsal directory override.
//! Normal compatible and independent launches do not select this path.
use std::path::PathBuf;
#[cfg(windows)]
use std::{env, fs};

#[cfg(windows)]
pub fn prepare() -> Option<PathBuf> {
    use std::os::windows::fs::MetadataExt;
    let root = PathBuf::from(env::var_os("PI_INDEPENDENT_DATA_ROOT")?);
    // Never redirect normal user profiles. Only the fresh synthetic scope
    // owned by the fixture can select this override before Tauri initializes.
    let profile = root.parent()?;
    let scratch = profile.parent()?;
    let base = scratch.parent()?;
    if root.file_name()?.to_str()? != ".pi-agent-independent-development"
        || profile.file_name()?.to_str()? != "pixh-windows-webview-profile"
        || !scratch
            .file_name()?
            .to_str()?
            .starts_with("pixh-runtime-custody-")
        || !base
            .file_name()?
            .to_str()?
            .starts_with("pixh-windows-private-preassembly-")
    {
        return None;
    }
    // No symlink or NTFS reparse point in the owned path and no relative /
    // alternate spelling accepted. The native profile is newly created.
    for path in [base, scratch, profile, &root] {
        let metadata = fs::symlink_metadata(path).ok()?;
        if !metadata.is_dir()
            || metadata.file_attributes() & 0x400 != 0
            || dunce::canonicalize(path).ok()? != dunce::simplified(path)
        {
            return None;
        }
    }
    let native = root.join("native-webview");
    fs::create_dir(&native).ok()?;
    Some(native)
}

#[cfg(not(windows))]
pub fn prepare() -> Option<PathBuf> {
    None
}
