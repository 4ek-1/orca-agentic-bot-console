use serde::{Deserialize, Serialize};
use std::{
    ffi::OsStr,
    fs::{self, OpenOptions},
    io::{self, Read},
    os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Component, Path, PathBuf, Prefix},
    ptr::null_mut,
};
use windows_sys::Win32::Storage::FileSystem::{
    GetFileInformationByHandle, MoveFileExW, ReplaceFileW, BY_HANDLE_FILE_INFORMATION,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
    FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
};

pub const FILE_SWAP_FLAG: &str = "--oabc-file-swap";
pub const OABC_SWAP_HELPER_ENV: &str = "ORCA_CONSOLE_OABC_SWAP_HELPER";
const LIMIT: u64 = 64 * 1024;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Swap {
        target: String,
        stage: String,
        kept: String,
    },
    Move {
        source: String,
        destination: String,
    },
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Reply {
    Rejected { reason: &'static str },
    Called { raw: i32, last_error: Option<i32> },
}

pub fn run_oabc_file_swap_cli(args: &[String]) -> Option<i32> {
    if !args.iter().any(|arg| arg == FILE_SWAP_FLAG) {
        return None;
    }
    let root = match args {
        [_, flag, root] if flag.as_str() == FILE_SWAP_FLAG => Path::new(root),
        _ => return Some(rejected("missing-root")),
    };
    let mut bytes = Vec::new();
    let invalid =
        io::stdin().take(LIMIT + 1).read_to_end(&mut bytes).is_err() || bytes.len() as u64 > LIMIT;
    if invalid {
        return Some(rejected("invalid-input"));
    }
    let reply = match serde_json::from_slice::<Request>(&bytes) {
        Ok(request) => execute(root, request),
        Err(_) => return Some(rejected("invalid-json")),
    };
    Some(emit(reply, 0))
}

fn rejected(reason: &'static str) -> i32 {
    emit(Reply::Rejected { reason }, 1)
}

fn emit(reply: Reply, code: i32) -> i32 {
    println!("{}", serde_json::to_string(&reply).expect("fixed reply"));
    code
}

fn execute(root: &Path, request: Request) -> Reply {
    let checked = match request {
        Request::Swap {
            target,
            stage,
            kept,
        } => check_names(root, &target, &stage, Some(&kept)),
        Request::Move {
            source,
            destination,
        } => check_names(root, &destination, &source, None),
    };
    match checked {
        Ok((first, second, third)) => invoke_win32(&first, &second, third.as_deref()),
        Err(reason) => Reply::Rejected { reason },
    }
}

fn validate_component(name: &str) -> Result<(), &'static str> {
    let base = name.split('.').next().unwrap_or("");
    let mut normalized = String::new();
    for character in base.chars() {
        let digit = "⁰¹²³⁴⁵⁶⁷⁸⁹"
            .chars()
            .position(|candidate| candidate == character);
        if let Some(digit) = digit {
            normalized.push((b'0' + digit as u8) as char);
        } else {
            normalized.extend(character.to_uppercase());
        }
    }
    let chars: Vec<char> = normalized.chars().collect();
    let device = matches!(normalized.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (matches!(chars.as_slice(), ['C', 'O', 'M', _] | ['L', 'P', 'T', _])
            && ('1'..='9').contains(&chars[3]));
    let forbidden = name.contains(|c: char| c.is_control() || "\\/:*?\"<>|~".contains(c));
    if name.is_empty() || name.ends_with(['.', ' ']) || device || forbidden {
        return Err("invalid-component");
    }
    Ok(())
}

fn resolve_path(root: &Path, relative: &str) -> Result<PathBuf, &'static str> {
    let mut resolved = root.to_owned();
    for (index, name) in relative.split('/').enumerate() {
        if index == 64 || relative.len() > 1024 {
            return Err("invalid-component");
        }
        validate_component(name)?;
        resolved.push(name);
    }
    Ok(resolved)
}

type CheckedPaths = (PathBuf, PathBuf, Option<PathBuf>);
type Identity = (u32, u64);

fn check_names(
    root: &Path,
    target: &str,
    stage: &str,
    kept: Option<&str>,
) -> Result<CheckedPaths, &'static str> {
    let target = resolve_path(root, target)?;
    let stage = resolve_path(root, stage)?;
    let kept = kept.map(|name| resolve_path(root, name)).transpose()?;
    let normalized = |p: &Path| p.to_string_lossy().to_lowercase();
    if kept.as_ref().is_some_and(|k| {
        normalized(k) == normalized(&target) || normalized(k) == normalized(&stage)
    }) {
        return Err("same-path");
    }
    let stage_identity = check_path(&stage, true)?;
    let target_identity = check_path(&target, kept.is_some())?;
    if let Some(name) = &kept {
        check_path(name, false)?;
    }
    if stage_identity == target_identity {
        return Err("same-path");
    }
    Ok((target, stage, kept))
}

fn check_path(path: &Path, present: bool) -> Result<Option<Identity>, &'static str> {
    let mut parts = path.components().peekable();
    let mut prefix = PathBuf::new();
    match parts.next() {
        Some(Component::Prefix(drive)) if matches!(drive.kind(), Prefix::Disk(_)) => {
            prefix.push(drive.as_os_str())
        }
        _ => return Err("not-local-drive"),
    }
    match parts.next() {
        Some(Component::RootDir) => prefix.push(r"\"),
        _ => return Err("not-absolute"),
    }
    while let Some(part) = parts.next() {
        if !matches!(part, Component::Normal(_)) {
            return Err("invalid-component");
        }
        prefix.push(part.as_os_str());
        let leaf = parts.peek().is_none();
        let metadata = match fs::symlink_metadata(&prefix) {
            Ok(value) => value,
            Err(e) if leaf && !present && e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("metadata-unavailable"),
        };
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err("reparse");
        }
        if leaf {
            if !present {
                return Err("occupied");
            }
            if !metadata.is_file() {
                return Err("not-file");
            }
            return check_leaf(&prefix).map(Some);
        }
        if !metadata.is_dir() {
            return Err("not-directory");
        }
    }
    Err("missing-leaf")
}

fn check_leaf(path: &Path) -> Result<Identity, &'static str> {
    let file = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|_| "leaf-open")?;
    // SAFETY: BY_HANDLE_FILE_INFORMATION is plain data and file owns a live handle.
    let mut data: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut data) } == 0 {
        return Err("leaf-info");
    }
    if data.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err("reparse");
    }
    if data.nNumberOfLinks != 1 {
        return Err("hard-link");
    }
    let index = ((data.nFileIndexHigh as u64) << 32) | u64::from(data.nFileIndexLow);
    Ok((data.dwVolumeSerialNumber, index))
}

fn wide(path: &Path) -> Vec<u16> {
    OsStr::new(path).encode_wide().chain(Some(0)).collect()
}

fn invoke_win32(target: &Path, stage: &Path, kept: Option<&Path>) -> Reply {
    let target = wide(target);
    let stage = wide(stage);
    let kept = kept.map(wide);
    // SAFETY: each operand has a terminator and lives across the call.
    let raw = unsafe {
        match kept.as_ref() {
            Some(path) => ReplaceFileW(
                target.as_ptr(),
                stage.as_ptr(),
                path.as_ptr(),
                0,
                null_mut(),
                null_mut(),
            ),
            None => MoveFileExW(stage.as_ptr(), target.as_ptr(), 0),
        }
    };
    let last_error = if raw == 0 {
        io::Error::last_os_error().raw_os_error()
    } else {
        None
    };
    Reply::Called { raw, last_error }
}

#[cfg(test)]
mod tests;
