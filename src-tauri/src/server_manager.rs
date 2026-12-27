//! ตัวจัดการ Node.js Backend ของ Orca Agentic Bot Console
//!
//! หน้าที่:
//! - ตรวจ `node.exe` ว่ามีเวอร์ชัน >= 22 หรือไม่ (ไม่พบ/เก่าเกิน -> Dialog ภาษาไทย ห้ามปิดเงียบ)
//! - เตรียม `DATA_DIR=%USERPROFILE%\.orca\console-data` และอ่านพอร์ตจาก settings.json
//! - spawn Backend ด้วย env `HOST=127.0.0.1`, `PORT`, `DATA_DIR`, `ORCA_CONSOLE_MODE=desktop`
//! - poll `GET http://127.0.0.1:<port>/api/health` (loopback-direct) ทุก 200ms ภายในงบ
//!   ที่ครอบ deadline ของ native stager ฝั่ง Node (60 วิ) + เวลาปล่อย stager (5 วิ) + margin
//! - ปิด child process พร้อม process tree ทั้งหมดให้สะอาดเมื่อผู้ใช้ออกจากโปรแกรม
//!   (Windows Job Object แบบ kill-on-close: stager ที่ Node spawn ไม่มีทางอยู่ต่อ)

use std::env;
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;

/// ข้อความ Dialog ภาษาไทยมาตรฐานเมื่อไม่พบ Node.js หรือเวอร์ชันต่ำกว่า 22 LTS
pub const NODE_MISSING_MESSAGE: &str = "ไม่พบ Node.js 22 LTS ขึ้นไปในโฟลเดอร์ติดตั้งมาตรฐาน กรุณาใช้ตัวติดตั้งจาก https://nodejs.org/ เลือกตำแหน่งเริ่มต้น แล้วเปิดโปรแกรมใหม่อีกครั้ง";

/// ข้อความ Dialog ภาษาไทยเมื่อ Backend ไม่ตอบสนองหลังรอ Healthcheck ครบ `HEALTH_TIMEOUT`
pub const SERVER_START_FAILED_MESSAGE: &str = "ไม่สามารถเริ่มเซิร์ฟเวอร์ภายในของ Orca Agentic Bot Console ได้ หากมีโปรแกรมอื่นใช้พอร์ตที่ตั้งไว้ ให้ปิดโปรแกรมนั้นหรือเปลี่ยนพอร์ตใน Settings แล้วลองใหม่ หากยังเริ่มไม่ได้ ให้ปิด Orca Agentic Bot Console และ backend ทุกตัว แล้วตรวจสอบบันทึกข้อผิดพลาดในโฟลเดอร์ข้อมูล";

pub const MIN_NODE_MAJOR: u32 = 22;
pub const DEFAULT_PORT: u16 = if REHEARSAL { 34170 } else { 3000 };

/// True only in the throwaway build made by `tools/update-rehearsal.mjs`
/// (cargo feature `rehearsal`, off by default). That build is a separate app
/// that never touches the owner's data, port or remote access.
pub const REHEARSAL: bool = cfg!(feature = "rehearsal");
const REHEARSAL_DATA_DIR: &str = "OABC Update Rehearsal Data";
pub const HEALTH_POLL_INTERVAL: Duration = Duration::from_millis(200);
const BACKEND_STDERR_MAX_BYTES: usize = 64 * 1024;
const BACKEND_STDERR_QUEUE_DEPTH: usize = 32;
const BACKEND_STDERR_MAX_LINE: usize = 4096;

/// Node-side bound for one native stager invocation
/// (`NATIVE_STAGER_TIMEOUT_MS` in `src/store.ts`). Kept here so the shell's
/// startup budget is derived from the real Node deadline instead of a shorter
/// guess; `startup_budget_covers_the_node_stager_deadline` guards the two sides
/// from drifting apart.
pub const NATIVE_STAGER_TIMEOUT: Duration = Duration::from_secs(60);
/// Node-side bound for a timed-out stager child to really exit after the kill
/// (`NATIVE_STAGER_KILL_WAIT_MS` in `src/store.ts`).
pub const NATIVE_STAGER_KILL_WAIT: Duration = Duration::from_secs(5);
/// Startup headroom on top of the Node stager deadline: process start, lock
/// acquisition and the health probe itself.
pub const HEALTH_STARTUP_MARGIN: Duration = Duration::from_secs(15);

/// How long the shell waits for `GET /api/health` before giving up on the
/// backend. The backend listens only after `store.init()` finishes, and a
/// normal pre-v2 startup may spend up to the stager deadline plus its kill wait
/// there, so the old 10 s budget cut a slow-but-normal backup short. This value
/// must stay greater than `NATIVE_STAGER_TIMEOUT + NATIVE_STAGER_KILL_WAIT`.
pub const HEALTH_TIMEOUT: Duration = Duration::from_secs(80);

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_SUSPENDED: u32 = 0x0000_0004;

/// เวลาสูงสุดที่ยอมให้ `node --version` ทำงานก่อนถือว่าค้าง (กัน startup ค้างทั้งแอป)
pub const NODE_VERSION_TIMEOUT: Duration = Duration::from_secs(5);
const NODE_VERSION_POLL_INTERVAL: Duration = Duration::from_millis(50);
/// จำนวนไบต์สูงสุดที่เก็บจาก stdout ของ probe (เวอร์ชัน Node สั้นกว่านี้มาก)
const NODE_VERSION_MAX_OUTPUT: usize = 64 * 1024;
/// เวลาสูงสุดที่ยอมรอให้ child ที่เพิ่ง kill ออกจริงก่อนทิ้งไว้ไม่ reap
const KILL_REAP_TIMEOUT: Duration = Duration::from_millis(200);
/// ระยะ poll ระหว่างรอ reap child ที่ kill แล้ว
const KILL_REAP_POLL_INTERVAL: Duration = Duration::from_millis(10);
/// เวลาสูงสุดที่ยอมรอให้ backend (และ process tree ที่ถูกสั่ง terminate) ออกจริง
/// ตอนปิดโปรแกรม; เกินกว่านี้จะปล่อย job handle ซึ่งยัง kill-on-close เป็น backstop
const TERMINATE_WAIT_TIMEOUT: Duration = Duration::from_secs(5);

/// ผลการตรวจ Node.js ที่พร้อมใช้งาน
#[derive(Debug, Clone)]
pub struct NodeInfo {
    pub program: PathBuf,
    pub version: String,
    pub major: u32,
}

/// อ่านเลข major จากข้อความ `node --version` เช่น `v22.11.0` -> `Some(22)`
pub fn parse_node_major(version: &str) -> Option<u32> {
    let trimmed = version.trim().trim_start_matches('v');
    let major = trimmed.split('.').next()?;
    major.parse::<u32>().ok()
}

#[cfg(windows)]
fn candidate_node_paths() -> Vec<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use std::ptr::null_mut;
    use windows_sys::Win32::UI::Shell::{SHGetFolderPathW, CSIDL_PROGRAM_FILES};

    let mut buffer = [0u16; 260];
    // Ask Windows for its standard Program Files directory, independent of
    // PATH, the working directory and caller-supplied environment variables.
    let result = unsafe {
        SHGetFolderPathW(
            null_mut(),
            CSIDL_PROGRAM_FILES as i32,
            null_mut(),
            0,
            buffer.as_mut_ptr(),
        )
    };
    if result < 0 {
        return Vec::new();
    }
    let end = buffer
        .iter()
        .position(|&unit| unit == 0)
        .unwrap_or(buffer.len());
    let program_files = PathBuf::from(std::ffi::OsString::from_wide(&buffer[..end]));
    vec![program_files.join("nodejs").join("node.exe")]
}

#[cfg(not(windows))]
fn candidate_node_paths() -> Vec<PathBuf> {
    vec![
        PathBuf::from("/usr/bin/node"),
        PathBuf::from("/usr/local/bin/node"),
    ]
}

fn node_command(program: &Path) -> Command {
    let mut command = Command::new(program);
    // Inherited Node/OpenSSL options can load code before the bundled entry.
    for (name, _) in env::vars_os() {
        let normalized = name.to_string_lossy().to_ascii_uppercase();
        if normalized.starts_with("NODE_") || normalized.starts_with("OPENSSL_") {
            command.env_remove(name);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

fn query_node_version(program: &Path) -> Option<String> {
    let mut command = node_command(program);
    command
        .arg("--version")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped());
    query_version_output(command, NODE_VERSION_TIMEOUT)
}

/// อ่าน stdout จนจบแบบจำกัดขนาด แต่ยัง drain ท่อต่อแม้เกินเพดาน
/// เพื่อไม่ให้ child ค้างเพราะ pipe เต็ม (หน่วยความจำไม่โตเกิน `NODE_VERSION_MAX_OUTPUT`)
fn read_stdout_capped(mut reader: impl Read) -> std::io::Result<Vec<u8>> {
    let mut collected = Vec::new();
    let mut chunk = [0_u8; 4096];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => return Ok(collected),
            Ok(read) => {
                let room = NODE_VERSION_MAX_OUTPUT.saturating_sub(collected.len());
                if room > 0 {
                    collected.extend_from_slice(&chunk[..read.min(room)]);
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
}

/// kill child แล้วรอ reap แบบมีขอบเขต ไม่เรียก `wait()` ที่บล็อกไม่จำกัด
///
/// ถ้า `kill()` ล้มเหลว (เช่น child จบไปแล้ว) จะไม่รอ reap เลย; ถ้าสำเร็จจะ poll
/// `try_wait()` ไม่เกิน `KILL_REAP_TIMEOUT` แล้วปล่อย child ที่ยังไม่จบไว้ ไม่ค้าง startup
fn kill_and_reap_bounded(child: &mut Child) {
    if child.kill().is_err() {
        return;
    }
    let reap_deadline = Instant::now() + KILL_REAP_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) | Err(_) => return,
            Ok(None) => {}
        }
        let remaining = reap_deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return;
        }
        std::thread::sleep(KILL_REAP_POLL_INTERVAL.min(remaining));
    }
}

/// รอผล `node --version` ภายใต้ deadline เดียวที่ครอบทั้งการรอ child และการเก็บ stdout
///
/// deadline เริ่มนับก่อน `spawn()` และการ poll แต่ละครั้งนอนไม่เกินเวลาที่เหลือ จึงไม่เลย
/// deadline จากการนอนของ probe เอง (OS scheduling/spawn latency อยู่นอกเหนือการควบคุม)
/// child ที่ค้าง, child ที่ทิ้ง descendant ซึ่งถือ stdout ไว้หลังตัวเอง exit, หรือ child ที่เขียน
/// เกิน pipe buffer ล้วนต้องไม่ทำให้ startup ค้าง: stdout ถูกอ่านใน thread แยกและรอด้วย
/// `recv_timeout` ไม่เกิน deadline เดียวกัน; เมื่อหมดเวลาหรือ poll ผิดพลาดจะ kill child
/// แล้ว reap แบบมีขอบเขต โดยไม่ join thread ที่อาจยังติดอยู่กับ pipe ของ descendant
fn query_version_output(mut command: Command, timeout: Duration) -> Option<String> {
    let deadline = Instant::now() + timeout;
    let mut child = command.spawn().ok()?;
    let stdout = child.stdout.take()?;

    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        // receiver อาจถูกทิ้งเมื่อหมด deadline: การส่งล้มเหลวไม่เป็นไร
        let _ = sender.send(read_stdout_capped(stdout));
    });

    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    kill_and_reap_bounded(&mut child);
                    return None;
                }
                std::thread::sleep(NODE_VERSION_POLL_INTERVAL.min(remaining));
            }
            Err(_) => {
                kill_and_reap_bounded(&mut child);
                return None;
            }
        }
    };

    let remaining = deadline.saturating_duration_since(Instant::now());
    let output = receiver.recv_timeout(remaining).ok()?.ok()?;
    let version = String::from_utf8(output).ok()?.trim().to_string();
    (status.success() && !version.is_empty()).then_some(version)
}

/// ค้นหา Node.js ที่มีเวอร์ชัน >= 22
pub fn find_node() -> Result<NodeInfo, String> {
    for candidate in candidate_node_paths() {
        if !candidate.is_absolute() || !candidate.is_file() {
            continue;
        }
        let Some(version) = query_node_version(&candidate) else {
            continue;
        };
        let Some(major) = parse_node_major(&version) else {
            continue;
        };
        if major >= MIN_NODE_MAJOR {
            return Ok(NodeInfo {
                program: candidate,
                version,
                major,
            });
        }
        // พบ Node แต่เวอร์ชันเก่าเกิน: เก็บไว้ใน log เท่านั้น ข้อความ Dialog ใช้ข้อความมาตรฐาน
        eprintln!("found outdated node at {}: {version}", candidate.display());
    }

    Err(NODE_MISSING_MESSAGE.to_string())
}

/// ลำดับความสำคัญของโฟลเดอร์ข้อมูล:
/// 1) `ORCA_CONSOLE_DATA_DIR` หรือ `DATA_DIR`
/// 2) `%USERPROFILE%\.orca\console-data`
///
/// ตัวซ้อมอัปเดต (`REHEARSAL`) ใช้โฟลเดอร์ของตัวเองเสมอ เพราะตัวติดตั้งเปิดโปรแกรมกลับโดยไม่ส่งต่อ
/// ตัวแปรแวดล้อม จึงพึ่ง override ไม่ได้
pub fn resolve_data_dir() -> PathBuf {
    if REHEARSAL {
        return env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(env::temp_dir)
            .join(REHEARSAL_DATA_DIR);
    }
    for key in ["ORCA_CONSOLE_DATA_DIR", "DATA_DIR"] {
        if let Ok(value) = env::var(key) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        }
    }
    match env::var_os("USERPROFILE") {
        Some(home) => PathBuf::from(home).join(".orca").join("console-data"),
        None => PathBuf::from(".orca").join("console-data"),
    }
}

/// Marker file the installed desktop app writes into its data directory.
/// The Node backend only enables the real Tailscale/Cloudflare CLIs when this
/// explicit file exists (and no test/dev signal is present).
pub const LIVE_INSTALL_MARKER_FILE: &str = "live-install.json";
const LIVE_INSTALL_MARKER_BODY: &str = "{\n  \"live\": true,\n  \"createdBy\": \"orca-console-desktop\"\n}\n";

/// True for symlinks, Windows reparse points and any other non-regular object.
/// The marker must be a real file written by this app, not an alias that
/// redirects the write somewhere else.
fn is_link_like(metadata: &std::fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

fn invalid_marker_path(message: &str) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidInput, message)
}

/// Translate an `NtCreateFile` status into an `std::io::Error`, keeping the
/// error kinds the marker logic branches on (`AlreadyExists`, `NotFound` and
/// `PermissionDenied`) rather than collapsing everything into `Other`.
#[cfg(windows)]
fn nt_status_to_io(status: windows_sys::Win32::Foundation::NTSTATUS) -> std::io::Error {
    use windows_sys::Win32::Foundation::{
        STATUS_ACCESS_DENIED, STATUS_OBJECT_NAME_COLLISION, STATUS_OBJECT_NAME_NOT_FOUND,
        STATUS_OBJECT_PATH_NOT_FOUND, STATUS_SHARING_VIOLATION,
    };
    match status {
        STATUS_OBJECT_NAME_COLLISION => std::io::Error::from(std::io::ErrorKind::AlreadyExists),
        STATUS_OBJECT_NAME_NOT_FOUND | STATUS_OBJECT_PATH_NOT_FOUND => {
            std::io::Error::from(std::io::ErrorKind::NotFound)
        }
        STATUS_ACCESS_DENIED | STATUS_SHARING_VIOLATION => {
            std::io::Error::from(std::io::ErrorKind::PermissionDenied)
        }
        other => std::io::Error::other(format!("NtCreateFile failed with status {other:#010x}")),
    }
}

/// Create or open a file *relative to an already-verified directory handle*
/// using `NtCreateFile` with `OBJECT_ATTRIBUTES.RootDirectory`.
///
/// This is the Windows counterpart to Unix `openat`: the name is resolved
/// against the pinned handle, never against a path string, so renaming or
/// swapping any ancestor of the original `data_dir` path after
/// `open_anchored_dir` cannot redirect the create. `FILE_OPEN_REPARSE_POINT`
/// means an existing link at the marker name is opened as the link itself
/// (and rejected by the caller's regular-file check) instead of being
/// followed.
#[cfg(windows)]
fn nt_create_relative(
    dir: &std::fs::File,
    name: &str,
    disposition: windows_sys::Wdk::Storage::FileSystem::NTCREATEFILE_CREATE_DISPOSITION,
    access: windows_sys::Win32::Storage::FileSystem::FILE_ACCESS_RIGHTS,
    create_options: windows_sys::Wdk::Storage::FileSystem::NTCREATEFILE_CREATE_OPTIONS,
) -> std::io::Result<std::fs::File> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle};
    use windows_sys::Wdk::Foundation::OBJECT_ATTRIBUTES;
    use windows_sys::Wdk::Storage::FileSystem::{
        NtCreateFile, FILE_OPEN_REPARSE_POINT, FILE_SYNCHRONOUS_IO_NONALERT,
    };
    use windows_sys::Win32::Foundation::{OBJ_CASE_INSENSITIVE, UNICODE_STRING};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_NORMAL, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, SYNCHRONIZE,
    };
    use windows_sys::Win32::System::IO::IO_STATUS_BLOCK;

    let mut units: Vec<u16> = name.encode_utf16().collect();
    let unicode = UNICODE_STRING {
        Length: (units.len() * std::mem::size_of::<u16>()) as u16,
        MaximumLength: (units.len() * std::mem::size_of::<u16>()) as u16,
        Buffer: units.as_mut_ptr(),
    };
    let mut attributes: OBJECT_ATTRIBUTES = unsafe { std::mem::zeroed() };
    attributes.Length = std::mem::size_of::<OBJECT_ATTRIBUTES>() as u32;
    attributes.RootDirectory = dir.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE;
    attributes.ObjectName = &unicode;
    attributes.Attributes = OBJ_CASE_INSENSITIVE;
    let mut io_status: IO_STATUS_BLOCK = unsafe { std::mem::zeroed() };
    let mut handle: windows_sys::Win32::Foundation::HANDLE = std::ptr::null_mut();

    // `FILE_SYNCHRONOUS_IO_NONALERT` requires `SYNCHRONIZE` in the desired
    // access; the add is harmless for callers that already pass `GENERIC_READ`.
    // `FILE_OPEN_REPARSE_POINT` never follows an existing link at that name.
    let access = access | SYNCHRONIZE;
    let create_options =
        create_options | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT;
    let status = unsafe {
        NtCreateFile(
            &mut handle,
            access,
            &attributes,
            &mut io_status,
            std::ptr::null(),
            FILE_ATTRIBUTE_NORMAL,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            disposition,
            create_options,
            std::ptr::null(),
            0,
        )
    };
    if status < 0 {
        return Err(nt_status_to_io(status));
    }
    Ok(unsafe { std::fs::File::from_raw_handle(handle) })
}

/// A verified, still-open handle to the marker's parent directory.
///
/// The handle pins the directory identity so a symlink/junction/reparse-point
/// swap of `data_dir` (or of the marker name) after verification cannot make
/// the marker write land outside the directory that was checked.
struct AnchoredDir {
    handle: std::fs::File,
    /// Canonical path the opened handle actually refers to. Unix writes the
    /// marker with `openat`, so only the Windows containment check and the
    /// tests read it.
    #[cfg_attr(any(unix, not(test)), allow(dead_code))]
    final_path: PathBuf,
}

/// Open `path` as a directory without following a link in its final component
/// and confirm the opened descriptor is still the directory the path names.
///
/// Unix is deliberately *not* walked component by component: legitimate system
/// paths contain symlinks (`/var` and `/tmp` on macOS, for example), so
/// rejecting them would break the marker on supported platforms. The final
/// `dev`/`ino` re-stat still fails closed when the path is swapped between the
/// open and the check, and every later create and marker write is
/// descriptor-relative with `O_NOFOLLOW`, so a swap after anchoring cannot
/// redirect a write. Windows, where ancestor junctions have no legitimate use
/// for the data directory, uses a full component walk instead (below).
#[cfg(unix)]
fn open_anchored_dir(path: &Path) -> std::io::Result<AnchoredDir> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let absolute = absolute_simplified(path)?;
    let handle = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&absolute)?;
    let opened = handle.metadata()?;
    if is_link_like(&opened) || !opened.is_dir() {
        return Err(invalid_marker_path(
            "live-install data directory is not a real directory",
        ));
    }
    // Re-stat through the path: a swap between `open` and `stat` changes the
    // inode and must fail closed instead of writing into the new target.
    let on_disk = std::fs::metadata(&absolute)?;
    if opened.dev() != on_disk.dev() || opened.ino() != on_disk.ino() {
        return Err(invalid_marker_path(
            "live-install data directory changed while opening it",
        ));
    }
    Ok(AnchoredDir {
        handle,
        final_path: absolute,
    })
}

/// Filesystem root for a parsed Windows prefix: `C:\` for a drive or
/// `\\server\share` for a UNC share. Device-namespace prefixes are refused
/// because a data directory must be an ordinary filesystem location.
#[cfg(windows)]
fn windows_root_path(prefix: std::path::Prefix<'_>) -> std::io::Result<PathBuf> {
    use std::path::Prefix;
    match prefix {
        Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => {
            Ok(PathBuf::from(format!("{}:\\", char::from(letter))))
        }
        Prefix::UNC(server, share) | Prefix::VerbatimUNC(server, share) => {
            let mut root = PathBuf::from(r"\\");
            root.push(server);
            root.push(share);
            Ok(root)
        }
        _ => Err(invalid_marker_path(
            "live-install data directory must be an ordinary filesystem path",
        )),
    }
}

/// Reject a handle that is not a plain directory and record its canonical path.
///
/// A symlink, junction or any other reparse point is refused instead of being
/// used as an anchor, because the marker and any missing components would then
/// be created outside the verified tree.
#[cfg(windows)]
fn verify_directory_handle(
    handle: std::fs::File,
    message: &'static str,
) -> std::io::Result<AnchoredDir> {
    use std::os::windows::fs::MetadataExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
    };
    let opened = handle.metadata()?;
    let attributes = opened.file_attributes();
    if is_link_like(&opened)
        || attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || attributes & FILE_ATTRIBUTE_DIRECTORY == 0
        || !opened.is_dir()
    {
        return Err(invalid_marker_path(message));
    }
    let final_path = handle_final_path(&handle)?;
    Ok(AnchoredDir { handle, final_path })
}

/// See [`open_anchored_dir`] (Unix). Windows anchors a directory by walking its
/// components from the volume root with `NtCreateFile(RootDirectory = parent)`.
///
/// A single full-pathname open re-resolved every intermediate component, so a
/// junction swapped into an ancestor after the ancestor check could still
/// redirect it (`FILE_FLAG_OPEN_REPARSE_POINT` protects only the final name).
/// Here the volume root is opened once, then each component is opened relative
/// to the already-verified parent handle with
/// `FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT`; the child is checked for
/// reparse points and for being a directory before the parent handle is
/// dropped. A junction or symlink at any component is therefore opened as the
/// link itself and rejected instead of followed. The final handle's canonical
/// path must still match the requested path, so a directory swapped into the
/// path after the walk fails closed too.
#[cfg(windows)]
fn open_anchored_dir(path: &Path) -> std::io::Result<AnchoredDir> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::path::Component;
    use windows_sys::Wdk::Storage::FileSystem::{FILE_DIRECTORY_FILE, FILE_OPEN};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ADD_FILE, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_READ_ATTRIBUTES, FILE_TRAVERSE, SYNCHRONIZE,
    };

    let absolute = absolute_simplified(path)?;
    let mut components = absolute.components().peekable();
    let prefix = match components.next() {
        Some(Component::Prefix(prefix)) => prefix.kind(),
        _ => {
            return Err(invalid_marker_path(
                "live-install data directory path is not absolute",
            ));
        }
    };
    if !matches!(components.next(), Some(Component::RootDir)) {
        return Err(invalid_marker_path(
            "live-install data directory path is not rooted at a volume",
        ));
    }
    let root_path = windows_root_path(prefix)?;
    // The volume root itself cannot be a reparse point, so this is the only
    // pathname open in the traversal; every component below it is resolved
    // against a pinned parent handle.
    let root = std::fs::OpenOptions::new()
        .access_mode(FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&root_path)?;
    let mut current = verify_directory_handle(
        root,
        "live-install data directory root is not a real directory",
    )?;

    while let Some(component) = components.next() {
        let name = match component {
            Component::Normal(name) => name,
            Component::CurDir => continue,
            _ => {
                return Err(invalid_marker_path(
                    "live-install data directory path must not contain '..'",
                ));
            }
        };
        let name = name
            .to_str()
            .ok_or_else(|| invalid_marker_path("live-install data directory name is not UTF-8"))?;
        // Ancestors only need traversal rights. Asking for `FILE_ADD_FILE` on
        // a read-only ancestor (for example `C:\Users`) would fail the open
        // even though the anchored directory itself is writable. The final
        // anchor needs it to create the marker relative to this handle.
        let access = if components.peek().is_some() {
            FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE
        } else {
            FILE_ADD_FILE | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE
        };
        let handle = nt_create_relative(
            &current.handle,
            name,
            FILE_OPEN,
            access,
            FILE_DIRECTORY_FILE,
        )?;
        // Verify (and thus reject reparse points) before the previous parent
        // handle is dropped: the child was resolved inside the pinned parent,
        // so an ancestor swap after this point cannot redirect it.
        current = verify_directory_handle(
            handle,
            "live-install data directory component is not a real directory",
        )?;
    }

    // Fail closed if the path no longer names the directory that was walked
    // (for example a different real directory moved into the path meanwhile).
    let expected = simplify_path(&std::fs::canonicalize(&absolute)?);
    if !same_windows_path(&current.final_path, &expected) {
        return Err(invalid_marker_path(
            "live-install data directory changed while opening it",
        ));
    }
    Ok(current)
}

/// Absolute path with any verbatim (`\\?\`) prefix removed, resolving a
/// relative path against the current directory first.
fn absolute_simplified(path: &Path) -> std::io::Result<PathBuf> {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    Ok(simplify_path(&absolute))
}

/// Canonical `VOLUME_NAME_DOS` path of an open handle (no `\\?\` prefix).
#[cfg(windows)]
fn handle_final_path(handle: &std::fs::File) -> std::io::Result<PathBuf> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFinalPathNameByHandleW, FILE_NAME_NORMALIZED, VOLUME_NAME_DOS,
    };
    let raw = handle.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE;
    let mut buffer = vec![0u16; 512];
    loop {
        let len = unsafe {
            GetFinalPathNameByHandleW(
                raw,
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                VOLUME_NAME_DOS | FILE_NAME_NORMALIZED,
            )
        };
        if len == 0 {
            return Err(std::io::Error::last_os_error());
        }
        if len as usize >= buffer.len() {
            buffer.resize(len as usize + 1, 0);
            continue;
        }
        let text = String::from_utf16_lossy(&buffer[..len as usize]);
        return Ok(simplify_path(Path::new(&text)));
    }
}

/// Compare two canonical Windows paths case-insensitively.
#[cfg(windows)]
fn same_windows_path(left: &Path, right: &Path) -> bool {
    left.to_string_lossy()
        .eq_ignore_ascii_case(&right.to_string_lossy())
}

/// Create a child directory *relative to an already-verified directory handle*
/// and return a verified handle to it.
///
/// Windows creates/opens the child with `NtCreateFile` rooted at `parent`, using
/// `FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT`, so a symlink/junction placed
/// at the component name is opened as the link itself and rejected by the
/// attribute check instead of being followed.
#[cfg(windows)]
fn create_child_dir_anchored(
    parent: &AnchoredDir,
    name: &std::ffi::OsStr,
) -> std::io::Result<AnchoredDir> {
    use windows_sys::Wdk::Storage::FileSystem::{
        FILE_CREATE, FILE_DIRECTORY_FILE, FILE_OPEN,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ADD_FILE, FILE_READ_ATTRIBUTES, FILE_TRAVERSE, SYNCHRONIZE,
    };

    let name = name
        .to_str()
        .ok_or_else(|| invalid_marker_path("live-install data directory name is not UTF-8"))?;
    let access = FILE_ADD_FILE | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE;
    let handle = match nt_create_relative(
        &parent.handle,
        name,
        FILE_OPEN,
        access,
        FILE_DIRECTORY_FILE,
    ) {
        Ok(handle) => handle,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            match nt_create_relative(
                &parent.handle,
                name,
                FILE_CREATE,
                access,
                FILE_DIRECTORY_FILE,
            ) {
                Ok(handle) => handle,
                // Lost a race: the component now exists, so open and verify it.
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    nt_create_relative(&parent.handle, name, FILE_OPEN, access, FILE_DIRECTORY_FILE)?
                }
                Err(error) => return Err(error),
            }
        }
        Err(error) => return Err(error),
    };
    verify_directory_handle(
        handle,
        "live-install data directory component is not a real directory",
    )
}

/// See [`create_child_dir_anchored`]. Unix uses `mkdirat` + `openat` with
/// `O_DIRECTORY | O_NOFOLLOW`, so the component is created and reopened
/// relative to `parent`'s descriptor and a pre-placed symlink is rejected
/// (`ELOOP`) rather than followed.
#[cfg(unix)]
fn create_child_dir_anchored(
    parent: &AnchoredDir,
    name: &std::ffi::OsStr,
) -> std::io::Result<AnchoredDir> {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::{AsRawFd, FromRawFd};
    let name_os = name;
    let name = std::ffi::CString::new(name_os.as_bytes())
        .map_err(|_| invalid_marker_path("invalid live-install directory name"))?;
    let parent_fd = parent.handle.as_raw_fd();
    let made = unsafe { libc::mkdirat(parent_fd, name.as_ptr(), 0o700) };
    if made != 0 {
        let error = std::io::Error::last_os_error();
        if error.kind() != std::io::ErrorKind::AlreadyExists {
            return Err(error);
        }
    }
    let raw = unsafe {
        libc::openat(
            parent_fd,
            name.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if raw < 0 {
        return Err(std::io::Error::last_os_error());
    }
    let handle = unsafe { std::fs::File::from_raw_fd(raw) };
    let opened = handle.metadata()?;
    if is_link_like(&opened) || !opened.is_dir() {
        return Err(invalid_marker_path(
            "live-install data directory component is not a real directory",
        ));
    }
    Ok(AnchoredDir {
        handle,
        final_path: parent.final_path.join(name_os),
    })
}

/// Find the deepest existing directory on `path`, verify it (no-follow, no
/// reparse point), and list the missing components from there down to `path`.
///
/// This is the *plan* half of anchored creation: the returned handle pins the
/// verified ancestor, so the caller may create the missing components relative
/// to it even if the path is renamed or swapped in between. The pathname walk
/// here only discovers where the missing tail starts; `open_anchored_dir`
/// re-verifies the whole chain with pinned handles on Windows, so a junction
/// swapped in after this walk cannot be followed.
fn plan_missing_dir_chain(path: &Path) -> std::io::Result<(AnchoredDir, Vec<std::ffi::OsString>)> {
    let absolute = absolute_simplified(path)?;
    let mut current = absolute.as_path();
    let mut missing: Vec<std::ffi::OsString> = Vec::new();
    loop {
        match std::fs::symlink_metadata(current) {
            Ok(metadata) => {
                if is_link_like(&metadata) {
                    return Err(invalid_marker_path(
                        "live-install data directory has a reparse point in its path",
                    ));
                }
                if !metadata.is_dir() {
                    return Err(invalid_marker_path(
                        "live-install data directory path is not a directory",
                    ));
                }
                break;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let Some(name) = current.file_name() else {
                    return Err(invalid_marker_path(
                        "live-install data directory path cannot be created",
                    ));
                };
                missing.push(name.to_os_string());
                let Some(parent) = current.parent() else {
                    return Err(invalid_marker_path(
                        "live-install data directory path cannot be created",
                    ));
                };
                if parent == current {
                    return Err(invalid_marker_path(
                        "live-install data directory path cannot be created",
                    ));
                }
                current = parent;
            }
            Err(error) => return Err(error),
        }
    }
    let anchor = open_anchored_dir(current)?;
    missing.reverse();
    Ok((anchor, missing))
}

/// Create `path` (and missing parents) one component at a time, each step
/// relative to the handle of the previous verified directory.
///
/// Replaces `create_dir_all`, which resolved the whole path name again after
/// the ancestor walk and could therefore follow a junction swapped in between.
/// The only pathname work left is the initial deepest-existing-ancestor search;
/// `open_anchored_dir` verifies that ancestor by walking components from the
/// volume root, and every creation afterwards is handle-relative.
fn create_dir_all_anchored(path: &Path) -> std::io::Result<AnchoredDir> {
    let (mut current, missing) = plan_missing_dir_chain(path)?;
    for name in missing {
        current = create_child_dir_anchored(&current, &name)?;
    }
    Ok(current)
}

/// Create (or accept) the marker strictly inside the verified directory.
#[cfg(unix)]
fn write_marker(dir: &AnchoredDir) -> std::io::Result<()> {
    use std::os::unix::io::{AsRawFd, FromRawFd};
    let name = std::ffi::CString::new(LIVE_INSTALL_MARKER_FILE)
        .map_err(|_| invalid_marker_path("invalid live-install marker name"))?;
    let dir_fd = dir.handle.as_raw_fd();
    // `openat` keeps the write relative to the verified handle; O_EXCL and
    // O_NOFOLLOW mean an existing entry is never followed or overwritten.
    let raw = unsafe {
        libc::openat(
            dir_fd,
            name.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            0o600,
        )
    };
    if raw >= 0 {
        let mut file = unsafe { std::fs::File::from_raw_fd(raw) };
        file.write_all(LIVE_INSTALL_MARKER_BODY.as_bytes())?;
        return file.sync_all();
    }
    let error = std::io::Error::last_os_error();
    if error.kind() != std::io::ErrorKind::AlreadyExists {
        return Err(error);
    }
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    let found = unsafe { libc::fstatat(dir_fd, name.as_ptr(), &mut stat, libc::AT_SYMLINK_NOFOLLOW) };
    if found != 0 {
        return Err(std::io::Error::last_os_error());
    }
    if stat.st_mode & libc::S_IFMT != libc::S_IFREG {
        return Err(invalid_marker_path(
            "live-install marker path is not a regular file",
        ));
    }
    Ok(())
}

/// Desired access for a marker file created by this app: ordinary read/write
/// plus `DELETE`, so a containment failure can remove exactly that file object
/// through its handle. `DELETE` is not implied by `GENERIC_READ`/`GENERIC_WRITE`.
#[cfg(windows)]
const MARKER_FILE_ACCESS: u32 = windows_sys::Win32::Foundation::GENERIC_READ
    | windows_sys::Win32::Foundation::GENERIC_WRITE
    | windows_sys::Win32::Storage::FileSystem::DELETE;

/// Open an existing marker *relative to the pinned directory handle*. Read-only
/// access keeps the containment identity check working even when the ACL denies
/// stronger access.
#[cfg(windows)]
fn open_marker_relative(dir: &AnchoredDir) -> std::io::Result<std::fs::File> {
    use windows_sys::Wdk::Storage::FileSystem::{FILE_NON_DIRECTORY_FILE, FILE_OPEN};
    nt_create_relative(
        &dir.handle,
        LIVE_INSTALL_MARKER_FILE,
        FILE_OPEN,
        windows_sys::Win32::Foundation::GENERIC_READ,
        FILE_NON_DIRECTORY_FILE,
    )
}

/// Create the marker with `FILE_CREATE` (the NT equivalent of `CREATE_NEW`)
/// relative to the pinned directory handle, and return its open handle plus
/// whether the handle carries `DELETE` access (i.e. whether handle-bound
/// cleanup can work). A restrictive ACL that denies `DELETE` degrades to a
/// plain create instead of failing the stamp; the caller then leaves a
/// containment-failure artifact in place rather than ever deleting by path.
#[cfg(windows)]
fn create_marker_file_relative(dir: &AnchoredDir) -> std::io::Result<(std::fs::File, bool)> {
    use windows_sys::Wdk::Storage::FileSystem::{FILE_CREATE, FILE_NON_DIRECTORY_FILE};
    match nt_create_relative(
        &dir.handle,
        LIVE_INSTALL_MARKER_FILE,
        FILE_CREATE,
        MARKER_FILE_ACCESS,
        FILE_NON_DIRECTORY_FILE,
    ) {
        Ok(file) => Ok((file, true)),
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => nt_create_relative(
            &dir.handle,
            LIVE_INSTALL_MARKER_FILE,
            FILE_CREATE,
            windows_sys::Win32::Foundation::GENERIC_READ
                | windows_sys::Win32::Foundation::GENERIC_WRITE,
            FILE_NON_DIRECTORY_FILE,
        )
        .map(|file| (file, false)),
        Err(error) => Err(error),
    }
}

/// Mark exactly the file object behind `file` for deletion at close.
///
/// `SetFileInformationByHandle(FileDispositionInfo)` is bound to the handle, so
/// a file swapped into the same path after creation is never touched. This is
/// the only cleanup used on the containment-failure path; there is deliberately
/// no path-based `remove_file` fallback.
#[cfg(windows)]
fn delete_created_marker(file: &std::fs::File) -> std::io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileDispositionInfo, SetFileInformationByHandle, FILE_DISPOSITION_INFO,
    };
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    let ok = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE,
            FileDispositionInfo,
            &info as *const FILE_DISPOSITION_INFO as *const core::ffi::c_void,
            std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

/// See [`write_marker`]. Windows creates and opens the marker with
/// `NtCreateFile` relative to the pinned directory handle, so renaming or
/// swapping an ancestor of the original `data_dir` path after anchoring cannot
/// redirect the write. The created handle is still checked against the
/// directory handle's final path as defence in depth.
///
/// When a freshly created marker fails that containment check, cleanup is
/// handle-bound: the created handle is marked for deletion before it is closed,
/// so the swap cannot redirect the delete onto an unrelated file at the path.
#[cfg(windows)]
fn write_marker(dir: &AnchoredDir) -> std::io::Result<()> {
    match open_marker_relative(dir) {
        Ok(file) => return verify_marker_handle(dir, &file),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let (mut file, deletable) = match create_marker_file_relative(dir) {
        Ok(created) => created,
        // Lost a race with an existing entry: verify whatever is there now.
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            let existing = open_marker_relative(dir)?;
            return verify_marker_handle(dir, &existing);
        }
        Err(error) => return Err(error),
    };
    if let Err(error) = verify_marker_handle(dir, &file) {
        if deletable {
            // The file we just created is not the verified marker. Delete that
            // handle's file object (and only it); a decoy swapped into the
            // marker's path stays untouched.
            let _ = delete_created_marker(&file);
        }
        drop(file);
        return Err(error);
    }
    file.write_all(LIVE_INSTALL_MARKER_BODY.as_bytes())?;
    file.sync_all()
}

#[cfg(windows)]
fn verify_marker_handle(dir: &AnchoredDir, file: &std::fs::File) -> std::io::Result<()> {
    let metadata = file.metadata()?;
    if is_link_like(&metadata) || !metadata.is_file() {
        return Err(invalid_marker_path(
            "live-install marker path is not a regular file",
        ));
    }
    // Derive the expectation from the pinned directory handle, not only from
    // the path string, so a swap of either is caught here.
    let expected = handle_final_path(&dir.handle)?.join(LIVE_INSTALL_MARKER_FILE);
    let actual = handle_final_path(file)?;
    if !same_windows_path(&actual, &expected) {
        return Err(invalid_marker_path(
            "live-install marker escaped the verified data directory",
        ));
    }
    Ok(())
}

/// Write the live-install marker for a real installed launch. Debug/Tauri-dev
/// builds must never call this: they keep the fake provider.
///
/// Symlink-safe: the parent directory is pinned with an open handle that must
/// not be a symlink/reparse point and must still match the path on disk, then
/// the marker is created relative to that handle (Unix `openat`) or verified
/// against its final path (Windows). An existing marker must be a plain
/// regular file; a pre-placed link cannot redirect the write.
pub fn ensure_live_install_marker(data_dir: &Path) -> std::io::Result<()> {
    let dir = match open_anchored_dir(data_dir) {
        Ok(dir) => dir,
        // Missing tail: create it component by component, each step relative
        // to the handle of the previous verified directory. `create_dir_all`
        // resolved the whole path name after the ancestor walk, so a junction
        // swapped in between could redirect the creation.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            create_dir_all_anchored(data_dir)?
        }
        Err(error) => return Err(error),
    };
    write_marker(&dir)
}

/// True only for a packaged, non-dev release: neither a Tauri dev/debug launch
/// nor a Rust debug build. This single predicate drives both the
/// live-install-marker stamp and the `ORCA_CONSOLE_DESKTOP_DEV` handshake.
pub fn is_production_release(is_dev: bool, debug_assertions: bool) -> bool {
    !is_dev && !debug_assertions
}

/// Value of `ORCA_CONSOLE_DESKTOP_DEV` passed to the Node backend.
///
/// `tauri dev --release` has `is_dev()` set while `debug_assertions` is off, so
/// the Rust release flag alone would misreport a dev launch as production and
/// let the backend keep the live provider. Any dev signal must arrive as `1`.
pub fn desktop_dev_env_value(is_dev: bool, debug_assertions: bool) -> &'static str {
    if is_production_release(is_dev, debug_assertions) {
        "0"
    } else {
        "1"
    }
}

/// True when the app was launched with an explicit data-dir override. The
/// installed marker is only stamped for the default canonical location.
pub fn has_explicit_data_dir_override() -> bool {
    REHEARSAL || ["ORCA_CONSOLE_DATA_DIR", "DATA_DIR"].iter().any(|key| {
        env::var(key)
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false)
    })
}

/// ข้อมูลย่อจาก settings.json ที่ Tray ต้องใช้ (อ่านเท่านั้น ไม่เขียนทับ)
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteAccessSnapshot {
    pub mode: String,
    pub port: u16,
    pub active_url: Option<String>,
}

impl RemoteAccessSnapshot {
    pub fn off() -> Self {
        Self {
            mode: "off".to_string(),
            port: DEFAULT_PORT,
            active_url: None,
        }
    }
}

fn string_field(value: &serde_json::Value, path: &[&str]) -> Option<String> {
    let mut cursor = value;
    for key in path {
        cursor = cursor.get(*key)?;
    }
    let text = cursor.as_str()?.trim();
    if text.is_empty() {
        None
    } else {
        Some(text.to_string())
    }
}

fn normalize_https_url(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.starts_with("https://") {
        trimmed.to_string()
    } else {
        format!("https://{trimmed}")
    }
}

/// แปลงค่า settings ที่อ่านได้เป็น URL ที่ใช้งานจริงของโหมดนั้น
pub fn active_url_for_settings(settings: &serde_json::Value, mode: &str) -> Option<String> {
    let remote = settings.get("remoteAccess")?;
    match mode {
        "tailscale-funnel" => string_field(remote, &["tailscaleFunnel", "url"]),
        "tailscale-serve" => string_field(remote, &["tailscaleServe", "url"]),
        "cloudflare-tunnel" => string_field(remote, &["cloudflareTunnel", "hostname"])
            .map(|host| normalize_https_url(&host)),
        _ => None,
    }
}

/// อ่าน settings.json แบบอ่านอย่างเดียวและคืนค่าที่ปลอดภัยเสมอ (ไฟล์หาย/เสีย -> ค่าเริ่มต้น off)
pub fn read_remote_access_snapshot(data_dir: &Path) -> RemoteAccessSnapshot {
    let settings_path = data_dir.join("settings.json");
    let Ok(raw) = std::fs::read_to_string(&settings_path) else {
        return RemoteAccessSnapshot::off();
    };
    let Ok(settings) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return RemoteAccessSnapshot::off();
    };

    let port = settings
        .get("server")
        .and_then(|server| server.get("port"))
        .and_then(|port| port.as_u64())
        .filter(|port| *port > 0 && *port <= u16::MAX as u64)
        .map(|port| port as u16)
        .unwrap_or(DEFAULT_PORT);

    let mode =
        string_field(&settings, &["remoteAccess", "mode"]).unwrap_or_else(|| "off".to_string());
    let mode = match mode.as_str() {
        "tailscale-funnel" | "tailscale-serve" | "cloudflare-tunnel" | "off" => mode,
        _ => "off".to_string(),
    };
    let active_url = active_url_for_settings(&settings, &mode);

    RemoteAccessSnapshot {
        mode,
        port,
        active_url,
    }
}

fn backend_entry(root: &Path) -> Option<PathBuf> {
    let entry = root.join("dist").join("server.js");
    (root.is_absolute()
        && entry.is_file()
        && root.join("public").join("index.html").is_file()
        && root.join("package.json").is_file())
    .then(|| simplify_path(&entry))
}

#[cfg(any(not(dev), test))]
fn bundled_server_entry(resource_dir: Option<&Path>) -> Option<PathBuf> {
    backend_entry(&resource_dir?.join("server"))
}

/// A packaged build contains only the resource lookup. Dev uses its compiled-in checkout.
pub fn resolve_server_entry(_resource_dir: Option<&Path>) -> Option<PathBuf> {
    #[cfg(dev)]
    {
        backend_entry(Path::new(env!("CARGO_MANIFEST_DIR")).parent()?)
    }
    #[cfg(not(dev))]
    {
        bundled_server_entry(_resource_dir)
    }
}

/// Tauri's `resource_dir()` คืน path แบบ verbatim (`\\?\C:\...`) ซึ่ง Node.js เปิดไฟล์ไม่ได้
/// (EISDIR) จึงต้องตัด prefix ก่อนส่งให้ `node.exe` ทุกครั้ง
pub fn simplify_path(path: &Path) -> PathBuf {
    dunce::simplified(path).to_path_buf()
}

/// Containment handle for the backend's whole process tree (Windows only).
///
/// The job is created with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, so every
/// process Node spawns (in particular the native stager) inherits the job and
/// is terminated when the shell terminates the job or closes the last handle.
/// The handle is deliberately kept for the whole lifetime of the backend.
#[cfg(windows)]
#[derive(Debug)]
struct JobHandle(isize);

#[cfg(windows)]
impl JobHandle {
    /// Create the job and assign the freshly spawned backend to it.
    ///
    /// Fails closed: if the job cannot be created, configured, or the child
    /// cannot be assigned, the caller refuses to run an uncontrolled tree. A
    /// backend that might outlive the shell would let a stager keep writing
    /// while another writer reclaims `settings.lock`.
    fn assign(child: &Child) -> std::io::Result<Self> {
        use std::ffi::c_void;
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if job.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let configured = unsafe {
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        let assigned = configured != 0
            && unsafe { AssignProcessToJobObject(job, child.as_raw_handle() as HANDLE) } != 0;
        if !assigned {
            let error = std::io::Error::last_os_error();
            unsafe { CloseHandle(job) };
            return Err(error);
        }
        Ok(JobHandle(job as isize))
    }

    /// Ask the OS to terminate every process currently in the job. The
    /// kill-on-close limit is the backstop when the handle is dropped.
    fn terminate(&self) {
        use windows_sys::Win32::Foundation::HANDLE;
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        unsafe { TerminateJobObject(self.0 as HANDLE, 1) };
    }

    /// Number of processes the job still tracks. `None` means the query failed;
    /// callers then fall back to waiting for the root child only.
    fn active_process_count(&self) -> Option<u32> {
        use std::ffi::c_void;
        use windows_sys::Win32::Foundation::HANDLE;
        use windows_sys::Win32::System::JobObjects::{
            JobObjectBasicAccountingInformation, QueryInformationJobObject,
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
        };
        let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe {
            QueryInformationJobObject(
                self.0 as HANDLE,
                JobObjectBasicAccountingInformation,
                &mut info as *mut _ as *mut c_void,
                std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                std::ptr::null_mut(),
            )
        };
        (ok != 0).then_some(info.ActiveProcesses)
    }
}

/// Resume the one initial thread of a process created with CREATE_SUSPENDED.
/// The process is already in its kill-on-close job before this is called.
#[cfg(windows)]
fn resume_initial_thread(process_id: u32) -> std::io::Result<()> {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Thread32First, Thread32Next, THREADENTRY32, TH32CS_SNAPTHREAD,
    };
    use windows_sys::Win32::System::Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME};

    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return Err(std::io::Error::last_os_error());
    }
    let mut entry: THREADENTRY32 = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
    let mut found = None;
    let mut has_entry = unsafe { Thread32First(snapshot, &mut entry) } != 0;
    while has_entry {
        if entry.th32OwnerProcessID == process_id {
            found = Some(entry.th32ThreadID);
            break;
        }
        has_entry = unsafe { Thread32Next(snapshot, &mut entry) } != 0;
    }
    unsafe { CloseHandle(snapshot) };
    let thread_id = found.ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "suspended backend thread was not found",
        )
    })?;
    let thread: HANDLE = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, thread_id) };
    if thread.is_null() {
        return Err(std::io::Error::last_os_error());
    }
    let resumed = unsafe { ResumeThread(thread) };
    unsafe { CloseHandle(thread) };
    if resumed == u32::MAX {
        Err(std::io::Error::last_os_error())
    } else if resumed != 1 {
        Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("backend initial thread had suspend count {resumed}, expected 1"),
        ))
    } else {
        Ok(())
    }
}

#[cfg(windows)]
impl Drop for JobHandle {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
        unsafe { CloseHandle(self.0 as HANDLE) };
    }
}

/// Node backend child plus the OS containment that ties its descendants to it.
///
/// On Windows the backend is assigned to a kill-on-close Job Object, so a
/// stager process Node spawned cannot keep running (and writing) after the
/// shell stops or gives up on Node. Other targets keep the plain child handle;
/// they are not a supported desktop target in this release.
#[derive(Debug)]
pub struct ManagedChild {
    child: Child,
    #[cfg(windows)]
    job: Option<JobHandle>,
}

impl ManagedChild {
    /// Wrap a bare child that has no job containment (tests and helper
    /// processes that are not the backend).
    fn from_child(child: Child) -> Self {
        #[cfg(windows)]
        {
            ManagedChild { child, job: None }
        }
        #[cfg(not(windows))]
        {
            ManagedChild { child }
        }
    }

    /// Spawn suspended, assign the process to its containment job, then resume
    /// its initial thread. This closes the scheduling window where Node could
    /// start application code before Job Object containment is established.
    fn spawn(command: Command) -> std::io::Result<Self> {
        Self::spawn_with_assignment_hook(command, |_| {})
    }

    fn spawn_with_assignment_hook(
        mut command: Command,
        after_assignment: impl FnOnce(u32),
    ) -> std::io::Result<Self> {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // Preserve the no-console launch behavior while adding suspension
            // until the process belongs to its kill-on-close job.
            command.creation_flags(CREATE_SUSPENDED | CREATE_NO_WINDOW);
        }
        let mut child = command.spawn()?;
        #[cfg(windows)]
        match JobHandle::assign(&child) {
            Ok(job) => {
                after_assignment(child.id());
                if let Err(error) = resume_initial_thread(child.id()) {
                    job.terminate();
                    wait_for_child_bounded(&mut child);
                    return Err(error);
                }
                Ok(ManagedChild { child, job: Some(job) })
            }
            Err(error) => {
                let _ = child.kill();
                wait_for_child_bounded(&mut child);
                Err(error)
            }
        }
        #[cfg(not(windows))]
        {
            after_assignment(child.id());
            Ok(ManagedChild { child })
        }
    }

    pub fn id(&self) -> u32 {
        self.child.id()
    }

    pub fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        self.child.try_wait()
    }

    /// Send a kill to the backend process itself. Prefer `terminate_and_wait`
    /// for shutdown, because it also terminates the contained descendants.
    pub fn kill(&mut self) -> std::io::Result<()> {
        self.child.kill()
    }

    pub fn wait(&mut self) -> std::io::Result<std::process::ExitStatus> {
        self.child.wait()
    }

    /// Terminate the backend and every process in its containment job, then
    /// wait a bounded time for the backend to be reaped. Closing the job handle
    /// afterwards is the final backstop (kill-on-close), so a descendant that
    /// appears late still cannot survive the shell.
    fn terminate_and_wait(&mut self) {
        #[cfg(windows)]
        if let Some(job) = &self.job {
            job.terminate();
        }
        // The child may already have exited; the wait below settles the handle.
        let _ = self.child.kill();
        let deadline = Instant::now() + TERMINATE_WAIT_TIMEOUT;
        loop {
            let root_done = match self.child.try_wait() {
                Ok(Some(_)) | Err(_) => true,
                Ok(None) => false,
            };
            #[cfg(windows)]
            let tree_done = self
                .job
                .as_ref()
                .and_then(|job| job.active_process_count())
                .map_or(true, |active| active == 0);
            #[cfg(not(windows))]
            let tree_done = true;
            if root_done && tree_done {
                break;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            std::thread::sleep(KILL_REAP_POLL_INTERVAL.min(remaining));
        }
        #[cfg(windows)]
        {
            self.job = None;
        }
    }
}

fn wait_for_child_bounded(child: &mut Child) {
    let deadline = Instant::now() + TERMINATE_WAIT_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) | Err(_) => return,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Ok(None) => return,
        }
    }
}

impl From<Child> for ManagedChild {
    fn from(child: Child) -> Self {
        ManagedChild::from_child(child)
    }
}

/// ตรวจว่าพอร์ต loopback ว่างจริงก่อน spawn node.exe
///
/// ถ้ามีโปรเซสอื่น (เช่น `npm start` ที่ค้างอยู่ หรือ Backend ที่ไม่ได้ปิดสะอาด)
/// ฟังพอร์ตนี้อยู่ ให้ล้มเหลวทันทีด้วย `AddrInUse` แล้วแสดง Dialog
/// "เริ่มเซิร์ฟเวอร์ไม่สำเร็จ" — ห้ามเปิดหน้าต่างไปเกาะเซิร์ฟเวอร์ของคนอื่น
pub fn ensure_port_available(port: u16) -> std::io::Result<()> {
    // PORT=0 คือให้ OS เลือกพอร์ตเอง (ใช้ในเทสต์) จึงไม่มีอะไรต้องตรวจ
    if port == 0 {
        return Ok(());
    }
    let listener = TcpListener::bind(("127.0.0.1", port))?;
    drop(listener);
    Ok(())
}

/// สั่งรัน Node Backend (ไม่เปิดหน้าต่างคอนโซล, ผูกกับ loopback เท่านั้น)
pub fn spawn_server(
    node: &NodeInfo,
    entry: &Path,
    port: u16,
    data_dir: &Path,
) -> std::io::Result<ManagedChild> {
    ensure_port_available(port)?;

    let entry = simplify_path(entry);
    if !node.program.is_absolute() || !entry.is_absolute() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Node and backend paths must be absolute",
        ));
    }
    let data_dir = simplify_path(data_dir);
    let work_dir = entry.parent().and_then(Path::parent).ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Backend has no resource directory",
        )
    })?;

    let mut command = node_command(&node.program);
    command
        .arg(&entry)
        .current_dir(work_dir)
        .env("HOST", "127.0.0.1")
        .env("PORT", port.to_string())
        .env("DATA_DIR", &data_dir)
        .env("ORCA_CONSOLE_MODE", "desktop")
        .env(
            "ORCA_CONSOLE_DESKTOP_DEV",
            desktop_dev_env_value(tauri::is_dev(), cfg!(debug_assertions)),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    // The Node backend cannot create/rename relative to a directory handle on
    // any supported platform. Point it at this same executable's staging entry
    // point so the backup publication is handle-relative in the desktop shell.
    if let Ok(stager) = std::env::current_exe() {
        command.env("ORCA_CONSOLE_NATIVE_STAGER", &stager);
        #[cfg(windows)]
        command.env(crate::oabc_file_swap::OABC_SWAP_HELPER_ENV, stager);
    }

    let mut child = ManagedChild::spawn(command)?;
    if let Some(stderr) = child.child.stderr.take() {
        drain_backend_stderr(stderr, &data_dir);
    }
    Ok(child)
}

fn redact_backend_stderr_line(line: &[u8]) -> Vec<u8> {
    if line.len() > BACKEND_STDERR_MAX_LINE {
        let mut omitted = b"[oversized backend stderr line omitted]".to_vec();
        omitted.extend(line.iter().rev().take_while(|byte| **byte == b'\n' || **byte == b'\r').copied().collect::<Vec<_>>().into_iter().rev());
        return omitted;
    }
    let text = String::from_utf8_lossy(line);
    let lower = text.to_ascii_lowercase();
    let content_end = text.trim_end_matches(|character| character == '\r' || character == '\n').len();
    let ending = &text[content_end..];
    let mut output = String::with_capacity(text.len());
    let mut cursor = 0;
    while cursor < content_end {
        let rest = &lower[cursor..];
        let mut sensitive: Option<(usize, usize)> = None;
        for needle in ["authorization", "cookie", "orca_session", "password", "passwd", "token", "pairingcode", "pairing_code", "pairing code", "bearer"] {
            let mut search_from = 0;
            let start = loop {
                let Some(offset) = rest[search_from..].find(needle) else { break None; };
                let candidate = cursor + search_from + offset;
                let mut reset_suffix = candidate + needle.len();
                while reset_suffix < content_end
                    && matches!(text.as_bytes()[reset_suffix], b' ' | b'\t' | b'"' | b'\'')
                {
                    reset_suffix += 1;
                }
                let is_product_reset = needle == "password"
                    && candidate >= 6
                    && &lower.as_bytes()[candidate - 6..candidate] == b"reset-"
                    && (candidate == 6 || !lower.as_bytes()[candidate - 7].is_ascii_alphabetic())
                    && (candidate + needle.len() == content_end
                        || (!lower.as_bytes()[candidate + needle.len()].is_ascii_alphanumeric()
                            && !matches!(lower.as_bytes()[candidate + needle.len()], b':' | b'=')))
                    && (reset_suffix == content_end
                        || !matches!(text.as_bytes()[reset_suffix], b':' | b'='));
                let is_bareword = needle == "bearer"
                    && (candidate + needle.len() == content_end
                        || !matches!(text.as_bytes()[candidate + needle.len()], b' ' | b'\t' | b'"' | b'\''));
                if !is_product_reset && !is_bareword { break Some(candidate); }
                search_from += offset + needle.len();
            };
            let Some(start) = start else { continue; };
            let mut value_start = start + needle.len();
            while value_start < content_end && matches!(text.as_bytes()[value_start], b' ' | b'\t' | b'"' | b'\'') { value_start += 1; }
            let is_bearer = needle == "bearer" && value_start > start + needle.len();
            let is_auth_header = needle == "authorization" || needle == "cookie";
            if is_auth_header {
                if value_start < content_end {
                    if matches!(text.as_bytes()[value_start], b':' | b'=') { value_start += 1; }
                    while value_start < content_end && matches!(text.as_bytes()[value_start], b' ' | b'\t' | b'"' | b'\'') { value_start += 1; }
                    if sensitive.as_ref().map_or(true, |(old_start, _)| start < *old_start) {
                        sensitive = Some((start, value_start));
                    }
                }
                continue;
            }
            if needle == "bearer" {
                if is_bearer && sensitive.as_ref().map_or(true, |(old_start, _)| start < *old_start) {
                    sensitive = Some((start, value_start));
                }
                continue;
            }
            if value_start < content_end {
                if matches!(text.as_bytes()[value_start], b':' | b'=') {
                    value_start += 1;
                    while value_start < content_end && matches!(text.as_bytes()[value_start], b' ' | b'\t' | b'"' | b'\'') { value_start += 1; }
                } else if lower[value_start..].starts_with("is ") {
                    value_start += 3;
                }
                if sensitive.as_ref().map_or(true, |(old_start, _)| start < *old_start) {
                    sensitive = Some((start, value_start));
                }
            }
        }
        if let Some((_, value_start)) = sensitive {
            output.push_str(&clean_backend_stderr_prefix(&text[cursor..value_start]));
            output.push_str("[REDACTED]");
            cursor = content_end;
            continue;
        }
        let byte = text.as_bytes()[cursor];
        if cursor + 9 <= content_end
            && byte.is_ascii_alphanumeric()
            && text.as_bytes()[cursor + 4] == b'-'
            && (cursor + 9 == content_end || !text.as_bytes()[cursor + 9].is_ascii_alphanumeric())
        {
            let code = &text.as_bytes()[cursor..cursor + 9];
            let valid = code[..4].iter().chain(code[5..].iter()).all(|byte| {
                byte.is_ascii_digit() || (byte.is_ascii_uppercase() && !matches!(*byte, b'I' | b'L' | b'O' | b'U'))
            });
            if valid {
                output.push_str("[REDACTED_CODE]");
                cursor += 9;
                continue;
            }
        }
        if byte.is_ascii_digit() {
            let start = cursor;
            while cursor < text.len() && text.as_bytes()[cursor].is_ascii_digit() { cursor += 1; }
            if cursor - start >= 6 { output.push_str("[REDACTED_CODE]"); }
            else { output.push_str(&text[start..cursor]); }
        } else if cursor + 2 < text.len()
            && text.as_bytes()[cursor].is_ascii_alphabetic()
            && text.as_bytes()[cursor + 1] == b':'
            && matches!(text.as_bytes()[cursor + 2], b'\\' | b'/')
        {
            output.push_str("[PATH]");
            cursor = text.len();
        } else if cursor + 1 < text.len() && text.as_bytes()[cursor..cursor + 2] == *b"\\\\" {
            output.push_str("[PATH]");
            cursor = text.len();
        } else {
            let ch = text[cursor..].chars().next().unwrap_or('\u{fffd}');
            output.push(ch);
            cursor += ch.len_utf8();
        }
    }
    output.push_str(ending);
    output.into_bytes()
}

/// Apply the non-marker cleanup to text that precedes a sensitive value.
/// Marker detection has already selected the earliest marker in this slice.
fn clean_backend_stderr_prefix(prefix: &str) -> String {
    let bytes = prefix.as_bytes();
    let mut output = String::with_capacity(prefix.len());
    let mut cursor = 0;
    while cursor < bytes.len() {
        if cursor + 2 < bytes.len()
            && bytes[cursor].is_ascii_alphabetic()
            && bytes[cursor + 1] == b':'
            && matches!(bytes[cursor + 2], b'\\' | b'/')
        {
            output.push_str("[PATH]");
            break;
        }
        if cursor + 1 < bytes.len() && bytes[cursor..cursor + 2] == *b"\\\\" {
            output.push_str("[PATH]");
            break;
        }
        if cursor + 9 <= bytes.len()
            && bytes[cursor].is_ascii_alphanumeric()
            && bytes[cursor + 4] == b'-'
            && (cursor + 9 == bytes.len() || !bytes[cursor + 9].is_ascii_alphanumeric())
        {
            let code = &bytes[cursor..cursor + 9];
            let valid = code[..4].iter().chain(code[5..].iter()).all(|byte| {
                byte.is_ascii_digit() || (byte.is_ascii_uppercase() && !matches!(*byte, b'I' | b'L' | b'O' | b'U'))
            });
            if valid {
                output.push_str("[REDACTED_CODE]");
                cursor += 9;
                continue;
            }
        }
        if bytes[cursor].is_ascii_digit() {
            let start = cursor;
            while cursor < bytes.len() && bytes[cursor].is_ascii_digit() { cursor += 1; }
            if cursor - start >= 6 { output.push_str("[REDACTED_CODE]"); }
            else { output.push_str(&prefix[start..cursor]); }
            continue;
        }
        let ch = prefix[cursor..].chars().next().unwrap_or('\u{fffd}');
        output.push(ch);
        cursor += ch.len_utf8();
    }
    output
}

fn open_backend_stderr_log(path: &Path) -> std::io::Result<std::fs::File> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
        let metadata = std::fs::symlink_metadata(parent)?;
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "backend log directory is not a plain directory"));
        }
    }
    let mut options = std::fs::OpenOptions::new();
    options.create(true).read(true).write(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "backend log is not a plain file"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::HANDLE;
        use windows_sys::Win32::Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION};
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle() as HANDLE, &mut info) };
        if ok == 0 {
            return Err(std::io::Error::last_os_error());
        }
        if info.nNumberOfLinks > 1 {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "backend log has multiple hard links"));
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.nlink() > 1 {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "backend log has multiple hard links"));
        }
    }
    Ok(file)
}

fn append_backend_stderr_line(file: &mut std::fs::File, line: &[u8]) -> std::io::Result<()> {
    let safe = redact_backend_stderr_line(line);
    if safe.is_empty() { return Ok(()); }
    let len = file.metadata()?.len() as usize;
    if len.saturating_add(safe.len()) > BACKEND_STDERR_MAX_BYTES {
        file.set_len(0)?;
        file.seek(SeekFrom::Start(0))?;
    } else {
        file.seek(SeekFrom::End(0))?;
    }
    file.write_all(&safe)
}

enum BackendStderrChunk {
    Data(Vec<u8>),
    Gap,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BackendStderrForwardState {
    Normal,
    DiscardingToNewline,
    GapPending,
}

fn forward_backend_stderr_chunk(
    sender: &mpsc::SyncSender<BackendStderrChunk>,
    chunk: &[u8],
    state: &mut BackendStderrForwardState,
) {
    let mut offset = 0;
    loop {
        match state {
            BackendStderrForwardState::DiscardingToNewline => {
                let Some(relative_newline) = chunk[offset..].iter().position(|byte| *byte == b'\n') else { return; };
                offset += relative_newline + 1;
                *state = BackendStderrForwardState::GapPending;
            }
            BackendStderrForwardState::GapPending => {
                if sender.try_send(BackendStderrChunk::Gap).is_err() {
                    *state = BackendStderrForwardState::DiscardingToNewline;
                    continue;
                }
                *state = BackendStderrForwardState::Normal;
            }
            BackendStderrForwardState::Normal => {
                if offset >= chunk.len() { return; }
                if sender.try_send(BackendStderrChunk::Data(chunk[offset..].to_vec())).is_err() {
                    *state = BackendStderrForwardState::DiscardingToNewline;
                    continue;
                }
                return;
            }
        }
        if offset >= chunk.len() { return; }
    }
}

/// Drain the child's pipe on a dedicated reader thread. Disk writes use a
/// bounded nonblocking queue on another thread; a slow/full filesystem drops
/// diagnostics rather than ever filling Node's stderr pipe.
fn drain_backend_stderr(stderr: impl Read + Send + 'static, data_dir: &Path) {
    let path = data_dir.join("logs").join("backend-stderr.log");
    let (sender, receiver) = mpsc::sync_channel::<BackendStderrChunk>(BACKEND_STDERR_QUEUE_DEPTH);
    std::thread::spawn(move || {
        let Ok(mut log) = open_backend_stderr_log(&path) else { return; };
        let mut line = Vec::new();
        let mut dropping_long_line = false;
        while let Ok(message) = receiver.recv() {
            let chunk = match message {
                BackendStderrChunk::Data(chunk) => chunk,
                BackendStderrChunk::Gap => {
                    line.clear();
                    dropping_long_line = false;
                    let _ = append_backend_stderr_line(&mut log, b"[backend stderr chunk dropped]\n");
                    continue;
                }
            };
            for byte in chunk {
                if dropping_long_line {
                    if byte == b'\n' {
                        let _ = append_backend_stderr_line(&mut log, b"[oversized backend stderr line omitted]\n");
                        dropping_long_line = false;
                        line.clear();
                    }
                } else if byte == b'\n' {
                    line.push(byte);
                    let _ = append_backend_stderr_line(&mut log, &line);
                    line.clear();
                } else if line.len() < BACKEND_STDERR_MAX_LINE {
                    line.push(byte);
                } else {
                    line.clear();
                    dropping_long_line = true;
                }
            }
        }
        if !dropping_long_line && !line.is_empty() {
            let _ = append_backend_stderr_line(&mut log, &line);
        }
    });
    std::thread::spawn(move || {
        let mut reader = std::io::BufReader::new(stderr);
        let mut chunk = vec![0_u8; 4096];
        let mut state = BackendStderrForwardState::Normal;
        loop {
            match reader.read(&mut chunk) {
                Ok(0) => break,
                Ok(read) => forward_backend_stderr_chunk(&sender, &chunk[..read], &mut state),
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
    });
}

/// ตรวจ JSON ของ /api/health ว่ามาจาก Backend ของเราจริง:
/// - `ok: true`
/// - `port` ตรงกับพอร์ตที่เราตั้ง (กันเซิร์ฟเวอร์แปลกปลอมบนพอร์ตเดียวกัน)
/// - `bindHost` เป็น loopback เท่านั้น
pub fn health_payload_ok(body: &str, expected_port: u16) -> bool {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        return false;
    };
    if value.get("ok").and_then(|ok| ok.as_bool()) != Some(true) {
        return false;
    }
    match value.get("port").and_then(|port| port.as_u64()) {
        Some(port) if port == u64::from(expected_port) => {}
        _ => return false,
    }
    matches!(
        value.get("bindHost").and_then(|host| host.as_str()),
        Some("127.0.0.1") | Some("::1")
    )
}

/// ถอดรหัส `Transfer-Encoding: chunked` (Node ใช้เมื่อ `writeHead()` + `end()`)
pub fn decode_chunked(body: &[u8]) -> Option<Vec<u8>> {
    let mut decoded = Vec::new();
    let mut cursor = 0_usize;

    loop {
        let line_end = body
            .get(cursor..)?
            .windows(2)
            .position(|window| window == b"\r\n")?
            + cursor;
        let line = std::str::from_utf8(body.get(cursor..line_end)?).ok()?;
        let size_text = line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_text, 16).ok()?;
        cursor = line_end + 2;

        if size == 0 {
            return Some(decoded);
        }
        decoded.extend_from_slice(body.get(cursor..cursor + size)?);
        cursor += size;
        if body.get(cursor..cursor + 2)? != b"\r\n" {
            return None;
        }
        cursor += 2;
    }
}

/// แปลง HTTP response ดิบ (bytes) เป็นผลตรวจสุขภาพของ Backend
pub fn parse_health_response(raw: &[u8], expected_port: u16) -> bool {
    let Some(split) = raw.windows(4).position(|window| window == b"\r\n\r\n") else {
        return false;
    };
    let head = String::from_utf8_lossy(&raw[..split]);
    let mut lines = head.split("\r\n");
    let Some(status_line) = lines.next() else {
        return false;
    };
    let mut parts = status_line.split_whitespace();
    if !matches!(parts.next(), Some("HTTP/1.1") | Some("HTTP/1.0")) {
        return false;
    }
    if parts.next() != Some("200") {
        return false;
    }

    let mut chunked = false;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("transfer-encoding")
                && value.to_ascii_lowercase().contains("chunked")
            {
                chunked = true;
            }
        }
    }

    let body_bytes = raw.get(split + 4..).unwrap_or_default();
    let decoded = if chunked {
        match decode_chunked(body_bytes) {
            Some(decoded) => decoded,
            None => return false,
        }
    } else {
        body_bytes.to_vec()
    };

    match std::str::from_utf8(&decoded) {
        Ok(body) => health_payload_ok(body, expected_port),
        Err(_) => false,
    }
}

/// ยิง `GET /api/health` แบบ HTTP/1.1 ตรงไปที่ loopback (ไม่ผ่าน proxy ใดๆ)
pub fn health_check_once(port: u16) -> bool {
    let address = format!("127.0.0.1:{port}");
    let Ok(socket_addr) = address.parse::<std::net::SocketAddr>() else {
        return false;
    };
    let Ok(mut stream) = TcpStream::connect_timeout(&socket_addr, Duration::from_secs(1)) else {
        return false;
    };

    let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(1)));

    let request = format!(
        "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nAccept: application/json\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }

    let mut response = Vec::new();
    let _ = stream.read_to_end(&mut response);
    parse_health_response(&response, port)
}

/// ผลการรอ Healthcheck
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HealthWait {
    Ready,
    ChildExited(Option<i32>),
    Timeout,
}

/// เจ้าของพอร์ต loopback ที่กำลังฟังอยู่ (ใช้ยืนยันว่าเป็น child ของเรา ไม่ใช่เซิร์ฟเวอร์อื่น)
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PortOwner {
    /// มี process PID นี้กำลัง LISTEN อยู่บน 127.0.0.1:<port>
    Owned(u32),
    /// ไม่มีใคร LISTEN อยู่ (ยังไม่ bind)
    Missing,
    /// ตรวจไม่ได้บนแพลตฟอร์มนี้ หรือระบบเรียก API ไม่สำเร็จ
    Unknown,
}

/// ตรวจว่า `dwNumEntries` พอดีกับ buffer ที่ Win32 คืนมาจริงก่อนสร้าง slice
#[cfg(windows)]
fn bounded_row_count(
    buffer_bytes: usize,
    entries: u32,
    rows_offset: usize,
    row_size: usize,
) -> Option<usize> {
    if row_size == 0 || rows_offset > buffer_bytes {
        return None;
    }
    let capacity = (buffer_bytes - rows_offset) / row_size;
    (entries as usize <= capacity).then_some(entries as usize)
}

/// ตรวจว่าแถวในตาราง TCP เป็น listener บน loopback จริง (ไม่รับ wildcard/LAN)
/// Backend ถูก spawn ด้วย `HOST=127.0.0.1`; การรับ wildcard จะเปิดหน้าต่างไปเกาะเซิร์ฟเวอร์ที่ฟังทุก interface
#[cfg(windows)]
fn is_loopback_listener_row(local_port: u16, local_addr: u32, target_port: u16) -> bool {
    const LOOPBACK_V4: u32 = u32::from_ne_bytes([127, 0, 0, 1]);
    local_port == target_port && local_addr == LOOPBACK_V4
}

/// หา PID ของโปรเซสที่กำลัง LISTEN บน 127.0.0.1:<port> (Windows: `GetExtendedTcpTable`)
#[cfg(windows)]
pub fn listening_port_owner(port: u16) -> PortOwner {
    use windows_sys::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, MIB_TCPTABLE_OWNER_PID,
        TCP_TABLE_OWNER_PID_LISTENER,
    };
    use windows_sys::Win32::Networking::WinSock::AF_INET;

    let mut size = 0_u32;
    // เรียกครั้งแรกเพื่อขอขนาดตาราง (คาดหวัง ERROR_INSUFFICIENT_BUFFER)
    let probe = unsafe {
        GetExtendedTcpTable(
            std::ptr::null_mut(),
            &mut size,
            0,
            AF_INET as u32,
            TCP_TABLE_OWNER_PID_LISTENER,
            0,
        )
    };
    if probe != ERROR_INSUFFICIENT_BUFFER && probe != NO_ERROR {
        return PortOwner::Unknown;
    }
    if size == 0 {
        return PortOwner::Missing;
    }

    // ใช้ Vec<u32> เพื่อให้ buffer มี alignment เพียงพอสำหรับ MIB_TCPTABLE_OWNER_PID
    let mut buffer = vec![0_u32; size.div_ceil(4) as usize];
    let result = unsafe {
        GetExtendedTcpTable(
            buffer.as_mut_ptr().cast(),
            &mut size,
            0,
            AF_INET as u32,
            TCP_TABLE_OWNER_PID_LISTENER,
            0,
        )
    };
    if result != NO_ERROR {
        return PortOwner::Unknown;
    }

    // อ่านจำนวนแถวและสร้าง slice จาก offset ของ struct โดยไม่สร้าง reference
    // ครอบ struct ทั้งก้อน (buffer อาจมีขนาดเท่าจำนวนแถวจริง ไม่ใช่ขนาด full struct)
    let entries = unsafe { std::ptr::read_unaligned(buffer.as_ptr().cast::<u32>()) };
    let rows_offset = std::mem::offset_of!(MIB_TCPTABLE_OWNER_PID, table);
    let row_size = std::mem::size_of::<MIB_TCPROW_OWNER_PID>();
    let Some(row_count) = bounded_row_count(size as usize, entries, rows_offset, row_size) else {
        return PortOwner::Unknown;
    };
    let rows_ptr = unsafe {
        buffer
            .as_ptr()
            .cast::<u8>()
            .add(rows_offset)
            .cast::<MIB_TCPROW_OWNER_PID>()
    };
    let rows = unsafe { std::slice::from_raw_parts(rows_ptr, row_count) };
    for row in rows {
        // dwLocalPort เก็บแบบ network byte order ใน 16 บิตล่าง
        let local_port = u16::from_be((row.dwLocalPort & 0xffff) as u16);
        // รับเฉพาะแถว 127.0.0.1 เท่านั้น: wildcard (0.0.0.0) และ LAN interface
        // ไม่ใช่ loopback-only backend ที่เราตั้ง HOST ไว้
        if is_loopback_listener_row(local_port, row.dwLocalAddr, port) {
            return PortOwner::Owned(row.dwOwningPid);
        }
    }
    PortOwner::Missing
}

#[cfg(not(windows))]
pub fn listening_port_owner(_port: u16) -> PortOwner {
    PortOwner::Unknown
}

/// สถานะของ child process ของเรา ณ ขณะหนึ่ง
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ChildState {
    Alive(u32),
    Exited(Option<i32>),
    Missing,
}

fn child_state(child: &Mutex<Option<ManagedChild>>) -> ChildState {
    let mut guard = child
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    match guard.as_mut() {
        Some(child) => match child.try_wait() {
            Ok(Some(status)) => ChildState::Exited(status.code()),
            Ok(None) => ChildState::Alive(child.id()),
            Err(_) => ChildState::Exited(None),
        },
        None => ChildState::Missing,
    }
}

/// จำนวน probe ที่ต้องผ่านติดกันเมื่อตรวจ PID เจ้าของพอร์ตไม่ได้
const HEALTH_CONFIRMING_PROBES: u8 = 2;

/// รอจนกว่า Backend ของเราจะตอบ Healthcheck, ออกก่อนกำหนดถ้า child ตาย หรือครบเวลา
///
/// กันการเปิดหน้าต่างไปเกาะเซิร์ฟเวอร์ของโปรเซสอื่น:
/// - child ของเราต้องยังมีชีวิตอยู่ทั้งก่อนและหลังการยิง health check
/// - ถ้าอ่านตาราง socket ได้ PID ที่ LISTEN บนพอร์ตนี้ต้องเป็น PID ของ child เท่านั้น
///   (`PortOwner::Owned`) ไม่ใช่ของ `npm start`/โปรเซสอื่นที่ยึดพอร์ตไว้ก่อน
pub fn wait_for_backend(
    child: &Mutex<Option<ManagedChild>>,
    port: u16,
    timeout: Duration,
) -> HealthWait {
    let deadline = Instant::now() + timeout;
    let mut confirming_probes = 0_u8;

    loop {
        let child_pid = match child_state(child) {
            ChildState::Alive(pid) => pid,
            ChildState::Exited(code) => return HealthWait::ChildExited(code),
            ChildState::Missing => return HealthWait::ChildExited(None),
        };

        if health_check_once(port) {
            let owned_by_child = match listening_port_owner(port) {
                PortOwner::Owned(pid) => pid == child_pid,
                PortOwner::Missing => false,
                PortOwner::Unknown => {
                    confirming_probes = confirming_probes.saturating_add(1);
                    confirming_probes >= HEALTH_CONFIRMING_PROBES
                }
            };
            // ยืนยันซ้ำว่า child ยังไม่ตายตอนที่รับ health (กัน race ตอน node กำลัง EADDRINUSE)
            if owned_by_child {
                if let ChildState::Alive(_) = child_state(child) {
                    return HealthWait::Ready;
                }
            }
        } else {
            confirming_probes = 0;
        }

        if Instant::now() >= deadline {
            return HealthWait::Timeout;
        }
        std::thread::sleep(HEALTH_POLL_INTERVAL);
    }
}

/// ปิด child process และ process tree ทั้งหมดให้เรียบร้อย (เรียกครั้งเดียวจาก Tray
/// "ออกจากโปรแกรม" หรือตอนแอปปิด หรือเมื่อ shell ยอมแพ้หลัง health deadline)
///
/// Windows: Job Object ของ backend ถูก terminate (kill-on-close) จึงไม่มี stager
/// หรือ descendant ใดรอดชีวิตอยู่ต่อหลัง Node ตาย -- `settings.lock` ที่ยังค้างอยู่
/// จะถูกกู้คืนได้อย่างปลอดภัยหลัง tree หายจริงแล้วเท่านั้น
pub fn stop_child(child: &mut Option<ManagedChild>) {
    if let Some(mut managed) = child.take() {
        managed.terminate_and_wait();
    }
}

/// เลือกพอร์ตสำหรับรีสตาร์ทหลังรีเซ็ตรหัสผ่าน: คงพอร์ตที่กำลังฟังอยู่เดิมเพื่อไม่ให้หลุดจากอุโมงค์ระยะไกล
pub fn restart_port(existing_port: u16, fallback_port: u16) -> u16 {
    if existing_port > 0 {
        existing_port
    } else if fallback_port > 0 {
        fallback_port
    } else {
        DEFAULT_PORT
    }
}

/// ผลลัพธ์จากการรันตัวช่วยรีเซ็ตรหัสผ่านออฟไลน์ (`dist/reset-password-cli.js`)
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResetCliOutcome {
    pub exit_code: i32,
    pub ok: bool,
    pub code: Option<String>,
    pub message: Option<String>,
    pub retry_after_sec: Option<u64>,
    pub revoked_session_count: Option<u64>,
}

/// คืนพาธเต็มของ `reset-password-cli.js` ที่อยู่ข้าง `dist/server.js`
pub fn reset_cli_entry(server_entry: &Path) -> Option<PathBuf> {
    let entry = simplify_path(server_entry);
    if !entry.is_absolute() {
        return None;
    }
    let cli = entry.parent()?.join("reset-password-cli.js");
    cli.is_file().then(|| simplify_path(&cli))
}

/// รัน `node.exe <dist>/reset-password-cli.js --yes-physical-confirm --json` แบบออฟไลน์ไม่ผ่าน shell
pub fn run_reset_password_cli(
    node: &NodeInfo,
    server_entry: &Path,
    data_dir: &Path,
) -> Result<ResetCliOutcome, String> {
    if !node.program.is_absolute() {
        return Err("เส้นทาง Node.js ต้องเป็นพาธเต็ม".to_string());
    }
    let cli_entry = reset_cli_entry(server_entry)
        .ok_or_else(|| "ไม่พบไฟล์ตัวช่วยรีเซ็ตรหัสผ่าน (dist/reset-password-cli.js)".to_string())?;
    let work_dir = cli_entry
        .parent()
        .and_then(Path::parent)
        .ok_or_else(|| "ไม่พบโฟลเดอร์หลักของเซิร์ฟเวอร์".to_string())?;
    let data_dir = simplify_path(data_dir);

    let mut command = node_command(&node.program);
    command
        .arg(&cli_entry)
        .arg("--yes-physical-confirm")
        .arg("--json")
        .current_dir(work_dir)
        .env("DATA_DIR", &data_dir)
        .env("ORCA_CONSOLE_DATA_DIR", &data_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let output = command
        .output()
        .map_err(|_| "ไม่สามารถเรียกตัวช่วยรีเซ็ตรหัสผ่านได้".to_string())?;
    let exit_code = output.status.code().unwrap_or(1);
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let parsed = serde_json::from_str::<serde_json::Value>(&stdout).ok();

    let ok = parsed
        .as_ref()
        .and_then(|v| v.get("ok"))
        .and_then(|v| v.as_bool())
        .unwrap_or(exit_code == 0);
    let code = parsed
        .as_ref()
        .and_then(|v| v.get("code"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let message = parsed
        .as_ref()
        .and_then(|v| v.get("message"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let retry_after_sec = parsed
        .as_ref()
        .and_then(|v| v.get("retryAfterSec"))
        .and_then(|v| v.as_u64());
    let revoked_session_count = parsed
        .as_ref()
        .and_then(|v| v.get("revokedSessionCount"))
        .and_then(|v| v.as_u64());

    Ok(ResetCliOutcome {
        exit_code,
        ok,
        code,
        message,
        retry_after_sec,
        revoked_session_count,
    })
}

// ---------------------------------------------------------------------------
// Native pre-v2 backup staging
// ---------------------------------------------------------------------------
//
// Node can read and validate legacy files, but it has no handle-relative
// create/rename primitive. These helpers perform the backup staging relative
// to directory handles opened once, so an ancestor swap after validation
// cannot redirect a temp file or its publication. The Node backend invokes
// this file's CLI entry point through the Tauri executable when the desktop
// shell passes `ORCA_CONSOLE_NATIVE_STAGER`.

/// One backup file to stage. The bytes are supplied by the Node backend, which
/// reads them with its verified contained reader, so the helper writes exactly
/// the validated source bytes.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeStagingEntry {
    directory: String,
    file_name: String,
    temp_name: String,
    contents_hex: String,
}

/// Input manifest for `--stage-pre-v2-backup`.
///
/// The root identity is the exact decimal `dev`/`ino` pair Node read with
/// `fs.stat(..., { bigint: true })`. It is carried as text so values above
/// `2^53` survive JSON without an f64 round-trip.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeStagingManifest {
    data_dir: String,
    root_dev: String,
    root_ino: String,
    dated_dir: String,
    entries: Vec<NativeStagingEntry>,
}

fn invalid_staging_path(message: &str) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidInput, message)
}

fn validate_single_component(name: &str) -> std::io::Result<()> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
        || name.contains(':')
    {
        return Err(invalid_staging_path(
            "native staging name is not a single safe component",
        ));
    }
    Ok(())
}

fn decode_hex(value: &str) -> std::io::Result<Vec<u8>> {
    if value.len() % 2 != 0 {
        return Err(invalid_staging_path("native staging contents are not hex"));
    }
    let mut bytes = Vec::with_capacity(value.len() / 2);
    let raw = value.as_bytes();
    let mut index = 0;
    while index < raw.len() {
        let high = (raw[index] as char)
            .to_digit(16)
            .ok_or_else(|| invalid_staging_path("native staging contents are not hex"))?;
        let low = (raw[index + 1] as char)
            .to_digit(16)
            .ok_or_else(|| invalid_staging_path("native staging contents are not hex"))?;
        bytes.push(((high << 4) | low) as u8);
        index += 2;
    }
    Ok(bytes)
}

/// Exact identity of a staged file handle. No value is narrowed through f64:
/// POSIX keeps the native `dev`/`ino` integers and Windows uses `FileIdInfo`
/// (128-bit file id plus 64-bit volume serial) rather than the legacy file
/// index, which is ambiguous on ReFS.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FileIdentity {
    #[cfg(unix)]
    Unix { dev: u64, ino: u64 },
    #[cfg(windows)]
    Windows {
        volume_serial: u64,
        file_id: [u8; 16],
    },
}

#[cfg(unix)]
fn file_handle_identity(file: &std::fs::File) -> std::io::Result<FileIdentity> {
    use std::os::unix::fs::MetadataExt;
    let metadata = file.metadata()?;
    Ok(FileIdentity::Unix {
        dev: metadata.dev(),
        ino: metadata.ino(),
    })
}

#[cfg(windows)]
fn file_handle_identity(file: &std::fs::File) -> std::io::Result<FileIdentity> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandleEx, FileIdInfo, FILE_ID_INFO,
    };
    let mut info: FILE_ID_INFO = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE,
            FileIdInfo,
            &mut info as *mut FILE_ID_INFO as *mut core::ffi::c_void,
            std::mem::size_of::<FILE_ID_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(FileIdentity::Windows {
        volume_serial: info.VolumeSerialNumber,
        file_id: info.FileId.Identifier,
    })
}

/// Exact identity of the data-root directory as Node reports it. On Windows
/// libuv derives `dev`/`ino` from `BY_HANDLE_FILE_INFORMATION`, so the helper
/// must read the same legacy pair to compare against the manifest; this is the
/// directory check only, never the staged-file check above.
#[cfg(unix)]
fn root_directory_identity(file: &std::fs::File) -> std::io::Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let metadata = file.metadata()?;
    Ok((metadata.dev(), metadata.ino()))
}

#[cfg(windows)]
fn root_directory_identity(file: &std::fs::File) -> std::io::Result<(u64, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        GetFileInformationByHandle(
            file.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE,
            &mut info,
        )
    };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let index = ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64;
    Ok((info.dwVolumeSerialNumber as u64, index))
}

fn parse_root_identity(value: &str) -> std::io::Result<u64> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(invalid_staging_path(
            "native staging root identity is not an exact decimal integer",
        ));
    }
    value
        .parse::<u64>()
        .map_err(|_| invalid_staging_path("native staging root identity is out of range"))
}

#[cfg(test)]
fn staging_root_identity(root: &Path) -> std::io::Result<(u64, u64)> {
    let dir = open_anchored_dir(root)?;
    root_directory_identity(&dir.handle)
}

fn open_verified_staging_root(
    data_dir: &str,
    expected_dev: &str,
    expected_ino: &str,
) -> std::io::Result<AnchoredDir> {
    let expected_dev = parse_root_identity(expected_dev)?;
    let expected_ino = parse_root_identity(expected_ino)?;
    let dir = open_anchored_dir(Path::new(data_dir))?;
    let metadata = dir.handle.metadata()?;
    if is_link_like(&metadata) || !metadata.is_dir() {
        return Err(invalid_staging_path(
            "native staging data directory is not a real directory",
        ));
    }
    let identity = root_directory_identity(&dir.handle).map_err(|_| {
        invalid_staging_path("native staging filesystem has no stable directory identity")
    })?;
    if identity != (expected_dev, expected_ino) {
        return Err(invalid_staging_path(
            "native staging data directory changed before staging",
        ));
    }
    Ok(dir)
}

#[cfg(windows)]
fn create_exclusive_file_relative(dir: &AnchoredDir, name: &str) -> std::io::Result<std::fs::File> {
    use windows_sys::Wdk::Storage::FileSystem::{FILE_CREATE, FILE_NON_DIRECTORY_FILE};
    nt_create_relative(&dir.handle, name, FILE_CREATE, MARKER_FILE_ACCESS, FILE_NON_DIRECTORY_FILE)
}

/// Linux/Android can create an *unnamed* temp inode (`O_TMPFILE`) in the
/// destination directory. That removes the temp name entirely: publication
/// links the verified descriptor and cleanup is just closing it, so neither
/// can ever act on a different entry that was swapped in at the old temp name.
#[cfg(any(target_os = "linux", target_os = "android"))]
fn create_exclusive_file_relative(dir: &AnchoredDir, _name: &str) -> std::io::Result<std::fs::File> {
    use std::os::unix::io::{AsRawFd, FromRawFd};
    let directory = std::ffi::CString::new(".")
        .map_err(|_| invalid_staging_path("native staging directory is invalid"))?;
    let raw = unsafe {
        libc::openat(
            dir.handle.as_raw_fd(),
            directory.as_ptr(),
            libc::O_RDWR | libc::O_TMPFILE | libc::O_CLOEXEC,
            0o600,
        )
    };
    if raw < 0 {
        // A named temp would reintroduce the name race this path exists to
        // remove, so an unsupported filesystem fails closed instead.
        return Err(std::io::Error::new(
            std::io::ErrorKind::Other,
            "native staging cannot create an unnamed temp file on this filesystem",
        ));
    }
    Ok(unsafe { std::fs::File::from_raw_fd(raw) })
}

/// No other POSIX target exposes a descriptor-relative publish primitive: both
/// `renameat` and `unlinkat` resolve a mutable name again. Fail closed rather
/// than publish through a name that can no longer be tied to the verified
/// inode.
#[cfg(all(unix, not(any(target_os = "linux", target_os = "android"))))]
fn create_exclusive_file_relative(
    _dir: &AnchoredDir,
    _name: &str,
) -> std::io::Result<std::fs::File> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "native staging has no descriptor-relative publish primitive on this platform",
    ))
}

#[cfg(windows)]
fn publish_file_relative(
    dir: &AnchoredDir,
    temp: &std::fs::File,
    name: &str,
) -> std::io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Wdk::Storage::FileSystem::{
        FileRenameInformation, NtSetInformationFile, FILE_RENAME_INFORMATION,
        FILE_RENAME_INFORMATION_0,
    };
    use windows_sys::Win32::System::IO::IO_STATUS_BLOCK;

    let units: Vec<u16> = name.encode_utf16().collect();
    let header = std::mem::offset_of!(FILE_RENAME_INFORMATION, FileName);
    let name_bytes = units.len() * std::mem::size_of::<u16>();
    let size = (header + name_bytes).max(std::mem::size_of::<FILE_RENAME_INFORMATION>());
    let mut buffer = vec![0_u8; size];
    let info = FILE_RENAME_INFORMATION {
        Anonymous: FILE_RENAME_INFORMATION_0 {
            // No-replace publication: an existing completed copy keeps its
            // bytes and this attempt fails closed instead of deleting it first.
            ReplaceIfExists: false,
        },
        RootDirectory: dir.handle.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE,
        FileNameLength: name_bytes as u32,
        FileName: [0],
    };
    unsafe {
        std::ptr::write(buffer.as_mut_ptr().cast::<FILE_RENAME_INFORMATION>(), info);
    }
    let name_slice: &[u8] =
        unsafe { std::slice::from_raw_parts(units.as_ptr().cast::<u8>(), name_bytes) };
    buffer[header..header + name_bytes].copy_from_slice(name_slice);
    let mut io_status: IO_STATUS_BLOCK = unsafe { std::mem::zeroed() };
    let status = unsafe {
        NtSetInformationFile(
            temp.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE,
            &mut io_status,
            buffer.as_ptr().cast::<core::ffi::c_void>(),
            size as u32,
            FileRenameInformation,
        )
    };
    if status < 0 {
        return Err(nt_status_to_io(status));
    }
    Ok(())
}

/// Publish the already-verified temp inode under the completed backup name.
///
/// Linux/Android link the temp descriptor through `/proc/self/fd/<fd>`, so the
/// kernel resolves the source from the descriptor itself; a file created at the
/// old temp name cannot be published. Publication is strictly no-replace: an
/// existing completed copy keeps its exact bytes and this attempt fails closed
/// with `AlreadyExists`. There is deliberately no unlink-then-link retry,
/// because a failure after the unlink would leave the completed name missing
/// and the previous copy destroyed.
#[cfg(any(target_os = "linux", target_os = "android"))]
fn publish_file_relative(
    dir: &AnchoredDir,
    temp: &std::fs::File,
    name: &str,
) -> std::io::Result<()> {
    use std::os::unix::io::AsRawFd;
    let dest = std::ffi::CString::new(name)
        .map_err(|_| invalid_staging_path("native staging destination is invalid"))?;
    let temp_path = std::ffi::CString::new(format!("/proc/self/fd/{}", temp.as_raw_fd()))
        .map_err(|_| invalid_staging_path("native staging temp descriptor is invalid"))?;
    let linked = unsafe {
        libc::linkat(
            libc::AT_FDCWD,
            temp_path.as_ptr(),
            dir.handle.as_raw_fd(),
            dest.as_ptr(),
            libc::AT_SYMLINK_FOLLOW,
        )
    };
    if linked == 0 {
        return Ok(());
    }
    Err(std::io::Error::last_os_error())
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "android"))))]
fn publish_file_relative(
    _dir: &AnchoredDir,
    _temp: &std::fs::File,
    _name: &str,
) -> std::io::Result<()> {
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "native staging has no descriptor-relative publish primitive on this platform",
    ))
}

#[cfg(windows)]
fn remove_temp_file(
    _dir: &AnchoredDir,
    _name: &str,
    file: &std::fs::File,
) -> std::io::Result<()> {
    delete_created_marker(file)
}

/// The unnamed temp inode is released by dropping the handle; no name is
/// resolved, so cleanup cannot remove a different entry.
#[cfg(any(target_os = "linux", target_os = "android"))]
fn remove_temp_file(
    _dir: &AnchoredDir,
    _name: &str,
    _file: &std::fs::File,
) -> std::io::Result<()> {
    Ok(())
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "android"))))]
fn remove_temp_file(
    _dir: &AnchoredDir,
    _name: &str,
    _file: &std::fs::File,
) -> std::io::Result<()> {
    Ok(())
}

#[cfg(windows)]
fn open_published_file(dir: &AnchoredDir, name: &str) -> std::io::Result<std::fs::File> {
    use windows_sys::Wdk::Storage::FileSystem::{FILE_NON_DIRECTORY_FILE, FILE_OPEN};
    nt_create_relative(
        &dir.handle,
        name,
        FILE_OPEN,
        windows_sys::Win32::Foundation::GENERIC_READ,
        FILE_NON_DIRECTORY_FILE,
    )
}

#[cfg(unix)]
fn open_published_file(dir: &AnchoredDir, name: &str) -> std::io::Result<std::fs::File> {
    use std::os::unix::io::{AsRawFd, FromRawFd};
    let name = std::ffi::CString::new(name)
        .map_err(|_| invalid_staging_path("native staging destination is invalid"))?;
    let raw = unsafe {
        libc::openat(
            dir.handle.as_raw_fd(),
            name.as_ptr(),
            // `O_NONBLOCK` keeps verification from waiting on a non-regular
            // destination such as a FIFO; the regular-file check below rejects
            // it without reading.
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
        )
    };
    if raw < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(unsafe { std::fs::File::from_raw_fd(raw) })
}

fn verify_published_file(
    dir: &AnchoredDir,
    name: &str,
    expected: &[u8],
    expected_identity: FileIdentity,
    staged: &mut std::fs::File,
) -> std::io::Result<()> {
    let file = open_published_file(dir, name)?;
    let metadata = file.metadata()?;
    if is_link_like(&metadata) || !metadata.is_file() || metadata.len() != expected.len() as u64 {
        return Err(invalid_staging_path(
            "native staging published file is not the expected regular file",
        ));
    }
    // The published name must still resolve to the exact file object that was
    // written and length-checked through the original temp descriptor.
    if file_handle_identity(&file)? != expected_identity
        || file_handle_identity(staged)? != expected_identity
    {
        return Err(invalid_staging_path(
            "native staging published file is not the verified temp file",
        ));
    }
    // Read the final bytes back through the *original* staged handle, not a
    // freshly opened path, so this readback cannot race a replaced name.
    use std::io::{Read, Seek, SeekFrom};
    staged.seek(SeekFrom::Start(0))?;
    let mut actual = Vec::with_capacity(expected.len());
    std::io::Read::by_ref(staged)
        .take(expected.len() as u64 + 1)
        .read_to_end(&mut actual)?;
    if actual != expected {
        return Err(invalid_staging_path(
            "native staging published file is not byte-identical",
        ));
    }
    Ok(())
}

/// Stage one file with a caller-injected writer so tests can inject a real
/// partial write followed by an I/O failure. The temp file is removed through
/// its handle (Windows) or relative to the directory descriptor (Unix) before
/// the error is returned.
fn stage_bytes_in_dir<F>(
    dir: &AnchoredDir,
    file_name: &str,
    temp_name: &str,
    bytes: &[u8],
    write: F,
) -> std::io::Result<()>
where
    F: FnOnce(&mut std::fs::File, &[u8]) -> std::io::Result<()>,
{
    validate_single_component(file_name)?;
    validate_single_component(temp_name)?;
    let mut temp = create_exclusive_file_relative(dir, temp_name)?;
    if let Err(error) = write(&mut temp, bytes) {
        let _ = remove_temp_file(dir, temp_name, &temp);
        drop(temp);
        return Err(error);
    }
    match temp.metadata() {
        Ok(metadata) if metadata.len() == bytes.len() as u64 => {}
        Ok(_) => {
            let _ = remove_temp_file(dir, temp_name, &temp);
            drop(temp);
            return Err(invalid_staging_path(
                "native staging temp file length is not the expected byte count",
            ));
        }
        Err(error) => {
            let _ = remove_temp_file(dir, temp_name, &temp);
            drop(temp);
            return Err(error);
        }
    }
    // Publish only after the write reports success, so a partial copy can never
    // appear under the completed backup name.
    let identity = match file_handle_identity(&temp) {
        Ok(identity) => identity,
        Err(error) => {
            let _ = remove_temp_file(dir, temp_name, &temp);
            drop(temp);
            return Err(error);
        }
    };
    let published = publish_file_relative(dir, &temp, file_name);
    if let Err(error) = published {
        let _ = remove_temp_file(dir, temp_name, &temp);
        drop(temp);
        return Err(error);
    }
    // Keep `temp` open through readback: on Windows the rename keeps the handle
    // valid, and on Linux/Android it is the unnamed inode just linked.
    verify_published_file(dir, file_name, bytes, identity, &mut temp)
}

fn stage_native_manifest(manifest: &NativeStagingManifest) -> std::io::Result<()> {
    validate_single_component(&manifest.dated_dir)?;
    let root = open_verified_staging_root(
        &manifest.data_dir,
        &manifest.root_dev,
        &manifest.root_ino,
    )?;
    let backups = create_child_dir_anchored(&root, std::ffi::OsStr::new("backups"))?;
    let dated = create_child_dir_anchored(&backups, std::ffi::OsStr::new(&manifest.dated_dir))?;
    let profiles = create_child_dir_anchored(&dated, std::ffi::OsStr::new("profiles"))?;
    for entry in &manifest.entries {
        let directory = match entry.directory.as_str() {
            "root" => &dated,
            "profiles" => &profiles,
            _ => {
                return Err(invalid_staging_path(
                    "native staging entry names an unknown destination directory",
                ))
            }
        };
        let bytes = decode_hex(&entry.contents_hex)?;
        stage_bytes_in_dir(directory, &entry.file_name, &entry.temp_name, &bytes, |file, data| {
            file.write_all(data)
        })?;
    }
    Ok(())
}

/// Entry point used by the Tauri executable itself when the Node backend asks
/// it to stage pre-v2 backups. Returns `Some(exit_code)` only when the staging
/// flag is present; normal application startup is untouched.
pub fn run_native_staging_cli(args: &[String]) -> Option<i32> {
    if !args.iter().any(|arg| arg == "--stage-pre-v2-backup") {
        return None;
    }
    let mut input = String::new();
    let result = std::io::stdin()
        .read_to_string(&mut input)
        .map_err(|error| error.to_string())
        .and_then(|_| {
            serde_json::from_str::<NativeStagingManifest>(&input).map_err(|_| "MANIFEST".to_string())
        })
        .and_then(|manifest| stage_native_manifest(&manifest).map_err(|error| {
            if error.kind() == std::io::ErrorKind::InvalidInput {
                "PATH_CONTAINMENT".to_string()
            } else if error.kind() == std::io::ErrorKind::Unsupported {
                "STAGING_UNSUPPORTED_PLATFORM".to_string()
            } else {
                "STAGING_IO".to_string()
            }
        }));
    match result {
        Ok(()) => {
            println!("{{\"ok\":true}}");
            Some(0)
        }
        Err(code) => {
            println!("{{\"ok\":false,\"error\":\"{code}\"}}");
            Some(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::Ordering;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        let dir = env::temp_dir().join(format!("orca-console-w5-{name}-{nanos}"));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn backend_stderr_redacts_split_secrets_and_omits_long_lines() {
        use std::collections::VecDeque;
        struct Chunks(VecDeque<Vec<u8>>);
        impl Read for Chunks {
            fn read(&mut self, output: &mut [u8]) -> std::io::Result<usize> {
                let Some(mut chunk) = self.0.pop_front() else { return Ok(0); };
                let count = chunk.len().min(output.len());
                output[..count].copy_from_slice(&chunk[..count]);
                if count < chunk.len() { chunk.drain(..count); self.0.push_front(chunk); }
                Ok(count)
            }
        }

        let dir = temp_dir("stderr-redaction");
        let path = dir.join("logs").join("backend-stderr.log");
        let chunks = Chunks(VecDeque::from(vec![
            b"startup password=split-".to_vec(),
            b"secret cookie: orca_session=private-cookie\n".to_vec(),
            b"{\"tok".to_vec(),
            b"en\": \"json-token\", \"password\": \"json password\"}\n".to_vec(),
            b"{\"authorization\":\"Bearer json-secret\"}\n".to_vec(),
            b"Bearer bare-secret\n".to_vec(),
            b"passwd=plain-secret\n".to_vec(),
            b"pairing code ABCD-EFGH\n".to_vec(),
            b"reset-password refused: stop the backend and remove only the named lock\n".to_vec(),
            b"cannot open C:\\Users\\synthetic name\\data.json\n".to_vec(),
            [vec![b'x'; BACKEND_STDERR_MAX_LINE + 10], b" pairingCode=123456\n".to_vec()].concat(),
        ]));
        drain_backend_stderr(chunks, &dir);
        let deadline = Instant::now() + Duration::from_secs(2);
        let contents = loop {
            if let Ok(contents) = fs::read(&path) {
                if contents.windows(b"oversized backend stderr".len()).any(|w| w == b"oversized backend stderr") { break contents; }
            }
            assert!(Instant::now() < deadline, "stderr logger did not flush its bounded tail");
            std::thread::sleep(Duration::from_millis(10));
        };
        let text = String::from_utf8_lossy(&contents);
        assert!(text.contains("password=[REDACTED]"));
        assert!(!text.contains("split-secret"));
        assert!(!text.contains("private-cookie"));
        assert!(!text.contains("json-token"));
        assert!(!text.contains("json password"));
        assert!(!text.contains("json-secret"));
        assert!(!text.contains("bare-secret"));
        assert!(!text.contains("plain-secret"));
        assert!(!text.contains("ABCD-EFGH"));
        assert!(text.contains("reset-password refused: stop the backend and remove only the named lock\n"));
        assert!(text.contains("passwd=[REDACTED]\n"));
        assert!(!text.contains("synthetic name"));
        assert!(text.contains("[PATH]"));
        assert!(text.contains("oversized backend stderr line omitted"));
        assert!(!text.contains("123456"));
        assert!(contents.len() <= BACKEND_STDERR_MAX_BYTES);

        let regression_lines = [
            "currentPassword=hunter2x",
            "{\"newPassword\":\"hunter2x\"}",
            "{\"accessToken\":\"abc123\"}, sessionToken: abc123",
            "ORCA_TOKEN=abc123, x-auth-token: abc123",
            "set-cookie: sid=abc123",
            "\"passwordHash\":\"ab12cd34\"",
            "--password hunter2x",
            "password is hunter2x",
            "token abc123",
            "{\\\"password\\\":\\\"hunter2x\\\"}",
            "pairing code 1234-ABCD",
            "setupPassword=hunter2x deviceToken=abc123 lockToken=def456 sessionCookie=private",
            "open 'C:\\Users\\synthetic name\\cookies.json' authorization: Bearer synthetic-token",
            "BearerAuth: Bearer secret-before-marker reset-password=synthetic-reset",
            "request 123456 cookie: session=synthetic-cookie",
            "reset-password=hunter2x",
            "{\"reset-password\":\"hunter2x\"}",
            "preset-password=hunter2x",
        ];
        for line in regression_lines {
            let redacted_bytes = redact_backend_stderr_line(line.as_bytes());
            let redacted = String::from_utf8_lossy(&redacted_bytes);
            assert!(redacted.contains("[REDACTED]"), "line was not redacted: {line}");
            for secret in ["hunter2x", "abc123", "sid=", "ab12cd34", "def456", "private"] {
                assert!(!redacted.contains(secret), "secret remained in {redacted}");
            }
        }
        let cleaned_path = String::from_utf8_lossy(&redact_backend_stderr_line(
            b"open 'C:\\Users\\synthetic name\\cookies.json' authorization: Bearer synthetic-token",
        )).into_owned();
        assert!(!cleaned_path.contains("C:\\"), "path prefix remained: {cleaned_path}");
        assert!(!cleaned_path.contains("synthetic name"), "path remained: {cleaned_path}");
        let cleaned_number = String::from_utf8_lossy(&redact_backend_stderr_line(
            b"request 123456 cookie: session=synthetic-cookie",
        )).into_owned();
        assert!(!cleaned_number.contains("123456"), "number before marker remained: {cleaned_number}");
        for line in [b"code 1234-ABCD here".as_slice(), b"id 1234-ABCD token=x".as_slice()] {
            let numeric_pairing_code = String::from_utf8_lossy(&redact_backend_stderr_line(line)).into_owned();
            assert!(!numeric_pairing_code.contains("1234-ABCD"), "numeric-leading pairing code remained: {numeric_pairing_code}");
        }
        let bearer_before_reset = String::from_utf8_lossy(&redact_backend_stderr_line(
            b"BearerAuth: Bearer secret-before-marker reset-password=synthetic-reset",
        )).into_owned();
        assert!(!bearer_before_reset.contains("secret-before-marker"), "bearer value remained: {bearer_before_reset}");
        assert!(!bearer_before_reset.contains("synthetic-reset"), "reset value remained: {bearer_before_reset}");
        assert_eq!(redact_backend_stderr_line(b"reset-password refused\n"), b"reset-password refused\n");
        assert_eq!(redact_backend_stderr_line(b"reset-password refused: remove settings.lock\n"), b"reset-password refused: remove settings.lock\n");

        let mut test_log = open_backend_stderr_log(&path).expect("open log for bounded appends");
        for index in 0..100 {
            let mut long_safe_line = vec![b'a'; 1000];
            long_safe_line.extend_from_slice(format!(" line-{index}\n").as_bytes());
            append_backend_stderr_line(&mut test_log, &long_safe_line).expect("bounded log append");
        }
        let rotated = fs::read(&path).expect("read bounded log");
        assert!(rotated.len() <= BACKEND_STDERR_MAX_BYTES);
        assert!(String::from_utf8_lossy(&rotated).contains("line-99"));
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn backend_stderr_redacts_numeric_codes_on_unmarked_and_marker_prefix_lines() {
        let unmarked = redact_backend_stderr_line(b"code 1234-ABCD here");
        assert!(!unmarked.windows(b"1234-ABCD".len()).any(|part| part == b"1234-ABCD"));
        let before_marker = redact_backend_stderr_line(b"id 1234-ABCD token=x");
        assert!(!before_marker.windows(b"1234-ABCD".len()).any(|part| part == b"1234-ABCD"));
    }

    #[test]
    fn backend_stderr_log_refuses_directories_and_hard_links() {
        let dir = temp_dir("stderr-log-target-types");
        let directory_target = dir.join("directory-target");
        fs::create_dir(&directory_target).expect("create directory target");
        assert!(open_backend_stderr_log(&directory_target).is_err(), "directory log target must be rejected");

        let original = dir.join("original.log");
        fs::write(&original, b"synthetic").expect("write original log");
        let hard_link = dir.join("backend-stderr.log");
        fs::hard_link(&original, &hard_link).expect("create hard link");
        assert!(open_backend_stderr_log(&hard_link).is_err(), "multiply-linked log target must be rejected");
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn backend_stderr_final_partial_line_uses_the_pinned_handle() {
        use std::sync::mpsc;
        struct GatedPartialLine(Option<mpsc::Receiver<()>>);
        impl Read for GatedPartialLine {
            fn read(&mut self, output: &mut [u8]) -> std::io::Result<usize> {
                let Some(release) = self.0.take() else { return Ok(0); };
                release.recv().expect("release partial line reader");
                let bytes = b"partial tail";
                output[..bytes.len()].copy_from_slice(bytes);
                Ok(bytes.len())
            }
        }

        let dir = temp_dir("stderr-pinned-tail");
        let path = dir.join("logs").join("backend-stderr.log");
        let (release_sender, release_receiver) = mpsc::channel();
        drain_backend_stderr(GatedPartialLine(Some(release_receiver)), &dir);
        let deadline = Instant::now() + Duration::from_secs(2);
        while !path.exists() {
            assert!(Instant::now() < deadline, "stderr writer did not open its log");
            std::thread::sleep(Duration::from_millis(5));
        }
        let renamed = path.with_file_name("backend-stderr.pinned.log");
        fs::rename(&path, &renamed).expect("rename pinned log");
        fs::write(&path, b"").expect("create replacement path");
        release_sender.send(()).expect("release partial line reader");
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            if fs::read(&renamed).is_ok_and(|bytes| bytes.windows(b"partial tail".len()).any(|w| w == b"partial tail")) { break; }
            assert!(Instant::now() < deadline, "partial tail did not reach pinned log handle");
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(fs::read(&path).expect("read replacement log"), b"");
        fs::remove_dir_all(dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn backend_stderr_log_refuses_reparse_symlinks() {
        let dir = temp_dir("stderr-log-symlink");
        let real_dir = dir.join("real-dir");
        fs::create_dir(&real_dir).expect("create real directory");
        let parent_link = dir.join("linked-dir");
        std::os::unix::fs::symlink(&real_dir, &parent_link).expect("create directory symlink");
        assert!(open_backend_stderr_log(&parent_link.join("backend-stderr.log")).is_err());

        let real_file = dir.join("real-file.log");
        fs::write(&real_file, b"synthetic").expect("create real file");
        let file_link = dir.join("linked-file.log");
        std::os::unix::fs::symlink(&real_file, &file_link).expect("create file symlink");
        assert!(open_backend_stderr_log(&file_link).is_err());
        fs::remove_dir_all(dir).ok();
    }

    #[cfg(windows)]
    #[test]
    fn backend_stderr_log_refuses_directory_reparse_points() {
        let dir = temp_dir("stderr-log-junction");
        let real_dir = dir.join("real-dir");
        fs::create_dir(&real_dir).expect("create real directory");
        let junction = dir.join("junction");
        let result = Command::new("cmd.exe")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(&junction)
            .arg(&real_dir)
            .output()
            .expect("run mklink");
        assert!(result.status.success(), "junction setup failed: {}", String::from_utf8_lossy(&result.stderr));
        assert!(open_backend_stderr_log(&junction.join("backend-stderr.log")).is_err());
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn backend_stderr_gap_discards_through_the_next_newline() {
        let (sender, receiver) = mpsc::sync_channel(2);
        let mut state = BackendStderrForwardState::Normal;
        sender.try_send(BackendStderrChunk::Data(b"queued line\n".to_vec())).expect("fill queue");
        sender.try_send(BackendStderrChunk::Data(b"queued second line\n".to_vec())).expect("fill queue");
        forward_backend_stderr_chunk(&sender, b"secret=value\nleaked-tail", &mut state);
        assert_eq!(state, BackendStderrForwardState::DiscardingToNewline);
        assert!(matches!(receiver.recv().expect("queued chunk"), BackendStderrChunk::Data(_)));
        assert!(matches!(receiver.recv().expect("second queued chunk"), BackendStderrChunk::Data(_)));
        forward_backend_stderr_chunk(&sender, b"still-secret\nsafe-line\n", &mut state);
        assert_eq!(state, BackendStderrForwardState::Normal);
        assert!(matches!(receiver.recv().expect("gap marker"), BackendStderrChunk::Gap));
        let BackendStderrChunk::Data(safe) = receiver.recv().expect("safe line") else { panic!("expected data after gap") };
        assert_eq!(safe, b"safe-line\n");
    }

    #[cfg(windows)]
    #[test]
    fn console_probe_child() {
        let (Ok(path), Ok(parent_pid)) = (
            std::env::var("ORCA_CONSOLE_PROBE_MARKER"),
            std::env::var("ORCA_CONSOLE_PARENT_PID"),
        ) else { return; };
        let parent_pid = parent_pid.parse::<u32>().expect("parent PID is numeric");
        let mut process_ids = [0u32; 256];
        let count = unsafe {
            windows_sys::Win32::System::Console::GetConsoleProcessList(
                process_ids.as_mut_ptr(),
                process_ids.len() as u32,
            )
        } as usize;
        assert!(count <= process_ids.len(), "console process list exceeded probe buffer");
        let attached_to_parent = process_ids[..count].contains(&parent_pid);
        let window = unsafe { windows_sys::Win32::System::Console::GetConsoleWindow() };
        let visible = !window.is_null()
            && unsafe { windows_sys::Win32::UI::WindowsAndMessaging::IsWindowVisible(window) } != 0;
        fs::write(path, format!("{count}|{attached_to_parent}|{visible}"))
            .expect("write child console probe");
    }

    #[cfg(windows)]
    #[test]
    fn backend_process_is_suspended_until_job_assignment() {
        let dir = temp_dir("suspended-backend-start");
        let marker = dir.join("child-ran.txt");
        let mut command = Command::new(std::env::current_exe().expect("test executable path"));
        command
            .args([
                "--exact",
                "server_manager::tests::console_probe_child",
                "--nocapture",
            ])
            .env("ORCA_CONSOLE_PROBE_MARKER", &marker)
            .env("ORCA_CONSOLE_PARENT_PID", std::process::id().to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut parent_console = [0u32; 256];
        let parent_count = unsafe {
            windows_sys::Win32::System::Console::GetConsoleProcessList(
                parent_console.as_mut_ptr(),
                parent_console.len() as u32,
            )
        } as usize;
        assert!(parent_count <= parent_console.len());
        assert!(parent_console[..parent_count].contains(&std::process::id()), "test process must start attached to a console");
        let marker_absent_before_resume = std::cell::Cell::new(false);
        let mut child = ManagedChild::spawn_with_assignment_hook(command, |pid| {
            marker_absent_before_resume.set(!marker.exists());
            assert_ne!(pid, std::process::id(), "child PID unexpectedly matches the test process");
            std::thread::sleep(Duration::from_millis(100));
            assert!(!marker.exists(), "fast child ran before resume");
        })
        .expect("spawn suspended child into job");
        let deadline = Instant::now() + Duration::from_secs(2);
        while !marker.exists() {
            assert!(Instant::now() < deadline, "resumed child did not write its console probe");
            std::thread::sleep(Duration::from_millis(5));
        }
        let console_probe = fs::read_to_string(&marker).expect("read child console probe");
        let fields = console_probe.split('|').collect::<Vec<_>>();
        assert_eq!(fields.len(), 3, "console probe has an unexpected shape: {console_probe}");
        assert_eq!(fields[1], "false", "backend child attached to the parent's console");
        assert_eq!(fields[2], "false", "backend child opened a visible console");
        let status = child.wait().expect("wait for fast child");
        assert!(status.success(), "fast child exited unsuccessfully: {status}");
        assert!(marker_absent_before_resume.get(), "child ran before job assignment");
        assert!(marker.exists(), "resumed child did not run");
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn parses_node_major_versions() {
        assert_eq!(parse_node_major("v22.11.0"), Some(22));
        assert_eq!(parse_node_major("v26.7.0\n"), Some(26));
        assert_eq!(parse_node_major("21.1.0"), Some(21));
        assert_eq!(parse_node_major("garbage"), None);
    }

    #[test]
    fn rejects_old_node_versions() {
        assert!(parse_node_major("v21.9.0").unwrap() < MIN_NODE_MAJOR);
        assert!(parse_node_major("v22.0.0").unwrap() >= MIN_NODE_MAJOR);
    }

    #[test]
    fn desktop_dev_flag_matches_the_marker_stamp_conditions() {
        // `tauri dev --release`: is_dev() is set while debug_assertions is off,
        // so the backend must still be told this is a dev launch.
        assert_eq!(desktop_dev_env_value(true, false), "1");
        assert_eq!(desktop_dev_env_value(true, true), "1");
        assert_eq!(desktop_dev_env_value(false, true), "1");
        // Only a packaged non-dev release may report production.
        assert_eq!(desktop_dev_env_value(false, false), "0");

        // The flag is "0" exactly when the marker-stamp predicate is true,
        // which is the handshake the live provider relies on.
        for (is_dev, debug_assertions) in [
            (false, false),
            (false, true),
            (true, false),
            (true, true),
        ] {
            assert_eq!(
                desktop_dev_env_value(is_dev, debug_assertions) == "0",
                is_production_release(is_dev, debug_assertions),
                "is_dev={is_dev} debug_assertions={debug_assertions}"
            );
        }
    }

    /// Create a directory link for tests. Windows directory symlinks need the
    /// symlink privilege, so fall back to a junction (`mklink /J`), which does
    /// not. Returns false when neither is available; the caller decides whether
    /// that is a skip or a hard setup failure.
    fn create_dir_link(target: &Path, link: &Path) -> bool {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).is_ok()
        }
        #[cfg(windows)]
        {
            if std::os::windows::fs::symlink_dir(target, link).is_ok() {
                return true;
            }
            std::process::Command::new("cmd")
                .arg("/C")
                .arg("mklink")
                .arg("/J")
                .arg(link)
                .arg(target)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .map(|status| status.success())
                .unwrap_or(false)
        }
    }

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    fn staging_manifest(
        root: &Path,
        dated: &str,
        entries: Vec<NativeStagingEntry>,
    ) -> NativeStagingManifest {
        let (dev, ino) = staging_root_identity(root).expect("stable root identity");
        NativeStagingManifest {
            data_dir: root.to_string_lossy().into_owned(),
            root_dev: dev.to_string(),
            root_ino: ino.to_string(),
            dated_dir: dated.to_string(),
            entries,
        }
    }

    fn staging_entry(
        directory: &str,
        file_name: &str,
        temp_name: &str,
        bytes: &[u8],
    ) -> NativeStagingEntry {
        NativeStagingEntry {
            directory: directory.to_string(),
            file_name: file_name.to_string(),
            temp_name: temp_name.to_string(),
            contents_hex: hex(bytes),
        }
    }

    #[cfg(any(windows, target_os = "linux", target_os = "android"))]
    #[test]
    fn native_staging_publishes_exact_bytes_relative_to_verified_handles() {
        let root = temp_dir("native-staging-basic");
        let manifest = staging_manifest(
            &root,
            "pre-v2-test",
            vec![
                staging_entry("root", "settings.json", "settings.json.a1.tmp", b"{\"schemaVersion\":1}"),
                staging_entry("profiles", "good.json", "good.json.a1.tmp", b"legacy profile bytes"),
                staging_entry("root", "active-profile.json", "active-profile.json.a1.tmp", b"active"),
            ],
        );

        stage_native_manifest(&manifest).expect("stage native backups");

        let backup = root.join("backups").join("pre-v2-test");
        assert_eq!(
            fs::read(backup.join("settings.json")).expect("settings backup"),
            b"{\"schemaVersion\":1}"
        );
        assert_eq!(
            fs::read(backup.join("profiles").join("good.json")).expect("profile backup"),
            b"legacy profile bytes"
        );
        assert_eq!(
            fs::read(backup.join("active-profile.json")).expect("active backup"),
            b"active"
        );
        let residue: Vec<_> = fs::read_dir(backup)
            .expect("backup listing")
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect();
        assert!(residue.is_empty(), "no temp file may survive: {residue:?}");
        fs::remove_dir_all(&root).ok();
    }

    #[cfg(any(windows, target_os = "linux", target_os = "android"))]
    #[test]
    fn native_staging_removes_a_partial_temp_and_retries_cleanly() {
        let root = temp_dir("native-staging-partial");
        let root_anchor = open_anchored_dir(&root).expect("root anchor");
        let backups = create_child_dir_anchored(&root_anchor, std::ffi::OsStr::new("backups"))
            .expect("backups anchor");
        let dated = create_child_dir_anchored(&backups, std::ffi::OsStr::new("pre-v2-partial"))
            .expect("dated anchor");

        let error = stage_bytes_in_dir(
            &dated,
            "settings.json",
            "settings.json.partial.tmp",
            b"exact legacy bytes",
            |file, data| {
                file.write_all(&data[..5])?;
                Err(std::io::Error::new(
                    std::io::ErrorKind::Other,
                    "injected EIO after a partial copy",
                ))
            },
        )
        .expect_err("partial write must fail");
        assert_eq!(error.kind(), std::io::ErrorKind::Other);
        assert!(!dated.final_path.join("settings.json").exists());
        assert!(!dated.final_path.join("settings.json.partial.tmp").exists());

        stage_bytes_in_dir(
            &dated,
            "settings.json",
            "settings.json.retry.tmp",
            b"exact legacy bytes",
            |file, data| file.write_all(data),
        )
        .expect("clean retry");
        assert_eq!(
            fs::read(dated.final_path.join("settings.json")).expect("published backup"),
            b"exact legacy bytes"
        );
        assert!(!dated.final_path.join("settings.json.retry.tmp").exists());
        fs::remove_dir_all(&root).ok();
    }

    /// Publication is no-replace on every supported target. An existing
    /// completed copy must keep its exact bytes and the attempt must fail with
    /// `AlreadyExists`; it must never be unlinked or renamed over first.
    #[cfg(any(windows, target_os = "linux", target_os = "android"))]
    #[test]
    fn native_staging_refuses_to_replace_an_existing_completed_backup() {
        let root = temp_dir("native-staging-existing");
        let root_anchor = open_anchored_dir(&root).expect("root anchor");
        let backups = create_child_dir_anchored(&root_anchor, std::ffi::OsStr::new("backups"))
            .expect("backups anchor");
        let dated = create_child_dir_anchored(&backups, std::ffi::OsStr::new("pre-v2-existing"))
            .expect("dated anchor");
        let completed = dated.final_path.join("settings.json");
        fs::write(&completed, b"previous completed bytes").expect("pre-existing backup");

        let error = stage_bytes_in_dir(
            &dated,
            "settings.json",
            "settings.json.existing.tmp",
            b"replacement bytes",
            |file, data| file.write_all(data),
        )
        .expect_err("an existing completed copy must not be replaced");
        assert_eq!(error.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(
            fs::read(&completed).expect("pre-existing backup readback"),
            b"previous completed bytes",
            "the previous completed copy keeps its exact bytes"
        );
        assert!(
            !dated.final_path.join("settings.json.existing.tmp").exists(),
            "the failed attempt leaves no temp entry"
        );
        drop(dated);
        drop(backups);
        drop(root_anchor);
        fs::remove_dir_all(&root).ok();
    }

    /// A publication that fails for any reason must not remove or replace the
    /// entry already occupying the completed name, and must clean its own temp.
    #[cfg(any(windows, target_os = "linux", target_os = "android"))]
    #[test]
    fn native_staging_failed_publication_preserves_the_occupying_entry() {
        let root = temp_dir("native-staging-failed-publish");
        let root_anchor = open_anchored_dir(&root).expect("root anchor");
        let backups = create_child_dir_anchored(&root_anchor, std::ffi::OsStr::new("backups"))
            .expect("backups anchor");
        let dated = create_child_dir_anchored(&backups, std::ffi::OsStr::new("pre-v2-failed"))
            .expect("dated anchor");
        let occupied = dated.final_path.join("settings.json");
        fs::create_dir(&occupied).expect("occupying directory");

        stage_bytes_in_dir(
            &dated,
            "settings.json",
            "settings.json.failed.tmp",
            b"replacement bytes",
            |file, data| file.write_all(data),
        )
        .expect_err("publication over a directory must fail");
        assert!(occupied.is_dir(), "the occupying entry is still a directory");
        assert!(
            !dated.final_path.join("settings.json.failed.tmp").exists(),
            "the failed publication cleans its own temp"
        );
        drop(dated);
        drop(backups);
        drop(root_anchor);
        fs::remove_dir_all(&root).ok();
    }

    /// Publication is per file, not a whole-batch transaction. A failure on a
    /// later entry leaves the entries already published under the dated
    /// directory and reports failure to the backend, which then fails the
    /// startup closed without touching any live legacy record.
    #[cfg(any(windows, target_os = "linux", target_os = "android"))]
    #[test]
    fn native_staging_failure_leaves_a_partially_populated_dated_directory() {
        let root = temp_dir("native-staging-partial-batch");
        let manifest = staging_manifest(
            &root,
            "pre-v2-partial-batch",
            vec![
                staging_entry(
                    "root",
                    "settings.json",
                    "settings.json.batch.tmp",
                    b"settings bytes",
                ),
                staging_entry(
                    "root",
                    "../escape.json",
                    "escape.json.batch.tmp",
                    b"must be rejected",
                ),
            ],
        );

        let error = stage_native_manifest(&manifest).expect_err("second entry must fail");
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);

        let backup = root.join("backups").join("pre-v2-partial-batch");
        assert_eq!(
            fs::read(backup.join("settings.json")).expect("first copy stays published"),
            b"settings bytes"
        );
        assert!(!backup.join("escape.json").exists());
        let residue: Vec<_> = fs::read_dir(&backup)
            .expect("backup listing")
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect();
        assert!(residue.is_empty(), "no temp file may survive: {residue:?}");
        fs::remove_dir_all(&root).ok();
    }

    /// On Linux the temp file is an unnamed `O_TMPFILE` inode. A different
    /// entry created at the old temp name must neither be published nor
    /// removed; publication resolves the verified descriptor itself.
    #[cfg(any(target_os = "linux", target_os = "android"))]
    #[test]
    fn native_staging_publishes_the_verified_inode_not_a_replaced_temp_name() {
        let root = temp_dir("native-staging-publish-race");
        let root_anchor = open_anchored_dir(&root).expect("root anchor");
        let backups = create_child_dir_anchored(&root_anchor, std::ffi::OsStr::new("backups"))
            .expect("backups anchor");
        let dated = create_child_dir_anchored(&backups, std::ffi::OsStr::new("pre-v2-race"))
            .expect("dated anchor");

        stage_bytes_in_dir(
            &dated,
            "settings.json",
            "settings.json.race.tmp",
            b"verified bytes",
            |file, data| {
                file.write_all(data)?;
                std::fs::write(
                    dated.final_path.join("settings.json.race.tmp"),
                    b"swapped bytes!",
                )?;
                Ok(())
            },
        )
        .expect("stage after a temp-name replacement");

        assert_eq!(
            fs::read(dated.final_path.join("settings.json")).expect("published backup"),
            b"verified bytes",
            "the published copy must be the verified temp inode, not the swapped entry"
        );
        assert_eq!(
            fs::read(dated.final_path.join("settings.json.race.tmp")).expect("swapped entry"),
            b"swapped bytes!",
            "the swapped entry must be left untouched"
        );
        drop(dated);
        drop(backups);
        drop(root_anchor);
        fs::remove_dir_all(&root).ok();
    }

    /// Failure cleanup must not remove a different entry that now occupies the
    /// old temp name; an unnamed temp inode only needs its descriptor closed.
    #[cfg(any(target_os = "linux", target_os = "android"))]
    #[test]
    fn native_staging_failure_does_not_remove_an_entry_recreated_at_the_temp_name() {
        let root = temp_dir("native-staging-cleanup-race");
        let root_anchor = open_anchored_dir(&root).expect("root anchor");
        let backups = create_child_dir_anchored(&root_anchor, std::ffi::OsStr::new("backups"))
            .expect("backups anchor");
        let dated = create_child_dir_anchored(&backups, std::ffi::OsStr::new("pre-v2-cleanup"))
            .expect("dated anchor");

        let error = stage_bytes_in_dir(
            &dated,
            "settings.json",
            "settings.json.cleanup.tmp",
            b"verified bytes",
            |file, data| {
                file.write_all(data)?;
                std::fs::write(
                    dated.final_path.join("settings.json.cleanup.tmp"),
                    b"replacement",
                )?;
                Err(std::io::Error::new(
                    std::io::ErrorKind::Other,
                    "injected EIO after a temp-name replacement",
                ))
            },
        )
        .expect_err("injected write failure must fail");
        assert_eq!(error.kind(), std::io::ErrorKind::Other);
        assert!(!dated.final_path.join("settings.json").exists());
        assert_eq!(
            fs::read(dated.final_path.join("settings.json.cleanup.tmp"))
                .expect("replacement entry"),
            b"replacement",
            "cleanup must not unlink an entry it did not create"
        );
        drop(dated);
        drop(backups);
        drop(root_anchor);
        fs::remove_dir_all(&root).ok();
    }

    /// The manifest carries dev/ino as decimal text so a value above `2^53`
    /// survives without an f64 round-trip. Parsing must accept the full u64
    /// range and reject anything that is not an exact decimal integer.
    #[test]
    fn root_identity_strings_are_parsed_without_f64_loss() {
        assert_eq!(
            parse_root_identity("9007199254740993").expect("2^53 + 1"),
            9007199254740993
        );
        assert_eq!(
            parse_root_identity(&u64::MAX.to_string()).expect("u64::MAX"),
            u64::MAX
        );
        for invalid in [
            "",
            "-1",
            "+1",
            "1.0",
            "0x10",
            "18446744073709551616",
        ] {
            assert!(
                parse_root_identity(invalid).is_err(),
                "invalid identity must fail closed: {invalid:?}"
            );
        }
    }

    /// Verification must reject a published name that resolves to a different
    /// regular file, even when the size and bytes match.
    #[test]
    fn published_verification_rejects_a_different_regular_file() {
        let root = temp_dir("native-staging-verify-identity");
        let dated = open_anchored_dir(&root).expect("root anchor");
        fs::write(root.join("settings.json"), b"same bytes!!").expect("published file");
        fs::write(root.join("decoy.json"), b"same bytes!!").expect("decoy file");
        let mut published = fs::File::open(root.join("settings.json")).expect("published handle");
        let identity = file_handle_identity(&published).expect("published identity");
        let decoy = fs::File::open(root.join("decoy.json")).expect("decoy handle");
        assert_ne!(
            identity,
            file_handle_identity(&decoy).expect("decoy identity"),
            "test setup must use two different inodes"
        );

        let error =
            verify_published_file(&dated, "decoy.json", b"same bytes!!", identity, &mut published)
                .expect_err("a different inode must be rejected");
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
        drop(published);
        drop(decoy);
        drop(dated);
        fs::remove_dir_all(&root).ok();
    }

    /// A non-regular destination (FIFO) must be rejected without blocking the
    /// verification open waiting for a writer.
    #[cfg(unix)]
    #[test]
    fn published_verification_rejects_a_fifo_without_blocking() {
        let root = temp_dir("native-staging-fifo");
        let dated = open_anchored_dir(&root).expect("root anchor");
        let fifo = root.join("settings.json");
        let fifo_name = std::ffi::CString::new(
            fifo.to_string_lossy().as_bytes().to_vec(),
        )
        .expect("fifo name");
        let created = unsafe { libc::mkfifo(fifo_name.as_ptr(), 0o600) };
        assert_eq!(created, 0, "fifo setup failed: {}", std::io::Error::last_os_error());

        let staged = root.join("staged.tmp");
        fs::write(&staged, b"x").expect("staged file");
        let mut staged = fs::File::open(&staged).expect("staged handle");
        let identity = file_handle_identity(&staged).expect("staged identity");
        let error = verify_published_file(&dated, "settings.json", b"x", identity, &mut staged)
            .expect_err("a FIFO must be rejected");
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
        fs::remove_file(&fifo).ok();
        fs::remove_file(&staged).ok();
        drop(dated);
        fs::remove_dir_all(&root).ok();
    }

    /// POSIX targets without a descriptor-relative publish primitive must fail
    /// closed instead of falling back to a name-based rename.
    #[cfg(all(unix, not(any(target_os = "linux", target_os = "android"))))]
    #[test]
    fn native_staging_fails_closed_without_a_descriptor_relative_publish() {
        let root = temp_dir("native-staging-unsupported");
        let root_anchor = open_anchored_dir(&root).expect("root anchor");
        let dated = create_child_dir_anchored(&root_anchor, std::ffi::OsStr::new("pre-v2-unsupported"))
            .expect("dated anchor");
        let error = stage_bytes_in_dir(
            &dated,
            "settings.json",
            "settings.json.unsupported.tmp",
            b"must not publish",
            |file, data| file.write_all(data),
        )
        .expect_err("staging must fail closed");
        assert_eq!(error.kind(), std::io::ErrorKind::Unsupported);
        assert!(!dated.final_path.join("settings.json").exists());
        drop(dated);
        drop(root_anchor);
        fs::remove_dir_all(&root).ok();
    }

    /// The backup root/dated/profile directories are pinned before the write.
    /// Replacing any of those names afterwards must not redirect the create or
    /// the publication; the file lands in the renamed pinned directory.
    #[cfg(any(windows, target_os = "linux", target_os = "android"))]
    #[test]
    fn native_staging_ignores_ancestor_replacement_after_anchoring() {
        let root = temp_dir("native-staging-swap");
        fs::create_dir_all(root.join("decoy")).expect("decoy");
        let root_anchor = open_anchored_dir(&root).expect("root anchor");
        let backups = create_child_dir_anchored(&root_anchor, std::ffi::OsStr::new("backups"))
            .expect("backups anchor");
        let dated = create_child_dir_anchored(&backups, std::ffi::OsStr::new("pre-v2-swap"))
            .expect("dated anchor");
        let profiles = create_child_dir_anchored(&dated, std::ffi::OsStr::new("profiles"))
            .expect("profiles anchor");

        // Swap the dated directory between validation (the anchored open) and
        // the temp create/publication. The nested profiles handle must be
        // closed first: Windows refuses to rename a directory with an open
        // descendant handle.
        drop(profiles);
        let pinned = root.join("backups").join("pre-v2-swap-pinned");
        fs::rename(root.join("backups").join("pre-v2-swap"), &pinned).expect("move pinned dated dir");
        fs::create_dir_all(root.join("backups").join("pre-v2-swap")).expect("swap decoy dated dir");

        stage_bytes_in_dir(
            &dated,
            "settings.json",
            "settings.json.swap.tmp",
            b"pinned bytes",
            |file, data| file.write_all(data),
        )
        .expect("stage after dated swap");
        assert_eq!(
            fs::read(pinned.join("settings.json")).expect("pinned backup"),
            b"pinned bytes"
        );
        assert!(
            !root
                .join("backups")
                .join("pre-v2-swap")
                .join("settings.json")
                .exists(),
            "the swapped-in directory must receive nothing"
        );

        // Close the dated handle before renaming its ancestor. The backups
        // handle stays pinned open across the swap.
        drop(dated);

        // Swap the whole backups root before creating the next dated
        // directory: the creation is relative to the pinned backups handle.
        let backups_pinned = root.join("backups-pinned");
        fs::rename(root.join("backups"), &backups_pinned).expect("move pinned backups root");
        fs::create_dir_all(root.join("backups")).expect("swap decoy backups root");
        let created = create_child_dir_anchored(&backups, std::ffi::OsStr::new("pre-v2-next"))
            .expect("create under pinned backups");
        assert!(backups_pinned.join("pre-v2-next").is_dir());
        assert!(created.final_path.starts_with(&backups_pinned));
        assert!(!root.join("backups").join("pre-v2-next").exists());

        drop(backups);
        drop(root_anchor);
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn native_staging_rejects_a_linked_backups_root_without_writing_outside() {
        let root = temp_dir("native-staging-linked");
        let outside = temp_dir("native-staging-outside");
        let link = root.join("backups");
        if !create_dir_link(&outside, &link) {
            eprintln!("skip: cannot create a directory link in this environment");
            fs::remove_dir_all(&root).ok();
            fs::remove_dir_all(&outside).ok();
            return;
        }
        let manifest = staging_manifest(
            &root,
            "pre-v2-linked",
            vec![staging_entry(
                "root",
                "settings.json",
                "settings.json.link.tmp",
                b"must not escape",
            )],
        );
        let error = stage_native_manifest(&manifest).expect_err("linked root must fail closed");
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
        assert!(fs::read_dir(&outside).expect("outside listing").next().is_none());
        fs::remove_dir(&link).ok();
        fs::remove_dir_all(&root).ok();
        fs::remove_dir_all(&outside).ok();
    }

    #[test]
    fn live_install_marker_anchors_the_parent_directory_handle() {        let root = temp_dir("live-marker-anchor");
        let anchor = open_anchored_dir(&root).expect("open verified data dir");
        assert!(anchor.final_path.is_absolute());
        assert!(anchor.final_path.is_dir());

        // A plain file is not a directory and must never be anchored.
        let file = root.join("not-a-directory.json");
        fs::write(&file, "x").expect("plain file");
        assert!(open_anchored_dir(&file).is_err());

        // A missing directory is created and verified before the marker write.
        let nested = root.join("nested").join("data");
        ensure_live_install_marker(&nested).expect("create nested data dir");
        assert!(nested.join(LIVE_INSTALL_MARKER_FILE).is_file());
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn live_install_marker_rejects_a_linked_data_directory() {
        let root = temp_dir("live-marker-linked-parent");
        let real = root.join("real-data");
        fs::create_dir_all(&real).expect("real data dir");
        let link = root.join("linked-data");
        if !create_dir_link(&real, &link) {
            eprintln!("skip: cannot create a directory link in this environment");
            fs::remove_dir_all(&root).ok();
            return;
        }

        // A symlinked/junctioned data_dir must fail closed and leave the real
        // directory untouched, even though the marker is absent.
        assert!(open_anchored_dir(&link).is_err());
        assert!(ensure_live_install_marker(&link).is_err());
        assert!(!real.join(LIVE_INSTALL_MARKER_FILE).exists());

        fs::remove_dir(&link).ok();
        fs::remove_dir_all(&root).ok();
    }

    /// A reparse point in an ancestor (not the data_dir itself) must be
    /// rejected before anything is created through it.
    #[cfg(windows)]
    #[test]
    fn live_install_marker_rejects_a_reparse_point_in_an_ancestor() {
        let root = temp_dir("live-marker-ancestor");
        let real = root.join("real");
        fs::create_dir_all(&real).expect("real dir");
        let link = root.join("linked-ancestor");
        if !create_dir_link(&real, &link) {
            eprintln!("skip: cannot create a directory link in this environment");
            fs::remove_dir_all(&root).ok();
            return;
        }

        // The link is an ancestor, not the final component: a final-component
        // check alone would miss it. The walk must fail before any directory
        // is created through the junction.
        let escaped = link.join("nested").join("data");
        assert!(ensure_live_install_marker(&escaped).is_err());
        assert!(
            !real.join("nested").exists(),
            "no directory may be created through the junction"
        );
        assert!(open_anchored_dir(&link.join("nested")).is_err());

        fs::remove_dir(&link).ok();
        fs::remove_dir_all(&root).ok();
    }

    /// Deterministic regression for the pre-anchor interval: an intermediate
    /// component is already a junction *before* `open_anchored_dir` starts.
    /// A single full-pathname open resolves that junction and anchors the real
    /// directory behind it; the component walk must open the junction itself
    /// (`FILE_OPEN_REPARSE_POINT`) and reject it, so nothing is ever created in
    /// the redirected tree.
    #[cfg(windows)]
    #[test]
    fn open_anchored_dir_rejects_a_junction_swapped_in_before_the_initial_open() {
        let root = temp_dir("live-marker-pre-anchor-swap");
        let real = root.join("real");
        let real_inner = real.join("inner");
        fs::create_dir_all(&real_inner).expect("real inner dir");
        let ancestor = root.join("ancestor");
        fs::create_dir_all(&ancestor).expect("placeholder ancestor");
        fs::remove_dir(&ancestor).expect("free the ancestor name");
        if !create_dir_link(&real, &ancestor) {
            fs::remove_dir_all(&root).ok();
            panic!(
                "test setup failed: cannot create a directory junction or symlink in this \
                 environment, so the pre-anchor regression cannot run"
            );
        }

        // The junction genuinely redirects a pathname lookup into the real
        // tree, which is what the old full-pathname open followed.
        let redirected = fs::canonicalize(ancestor.join("inner")).expect("junction target");
        let target = fs::canonicalize(&real_inner).expect("real target");
        assert!(
            same_windows_path(&simplify_path(&redirected), &simplify_path(&target)),
            "test setup must redirect the path through the junction"
        );

        // The walk must reject the junction itself, not anchor its target.
        match open_anchored_dir(&ancestor.join("inner")) {
            Ok(_) => panic!("a junction present before the initial open must be rejected"),
            Err(error) => assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput),
        }
        // The public marker path must fail closed through the same traversal
        // and leave no marker in the redirected real directory.
        assert!(ensure_live_install_marker(&ancestor.join("inner")).is_err());
        assert!(!real_inner.join(LIVE_INSTALL_MARKER_FILE).exists());

        // A missing tail below the junction must not be created through it.
        assert!(plan_missing_dir_chain(&ancestor.join("nested").join("data")).is_err());
        assert!(!real.join("nested").exists());
        assert!(!real_inner.join(LIVE_INSTALL_MARKER_FILE).exists());

        fs::remove_dir(&ancestor).ok();
        fs::remove_dir_all(&root).ok();
    }

    /// Deterministic reproduction of the path-swap race the pathname create
    /// used to allow: after the anchored handle is taken, the data directory
    /// is renamed away and a different directory is moved into the same path,
    /// so the `data_dir` path no longer names the pinned directory. The marker
    /// must land in the directory pinned by the handle, never in the swapped
    /// target.
    ///
    /// Windows refuses to rename an *ancestor* that still contains an open
    /// directory handle (the pin itself blocks that swap), but renaming the
    /// anchored directory and reusing its now-free path is allowed, which is
    /// the reachable form of the same check-to-create gap.
    #[cfg(windows)]
    #[test]
    fn live_install_marker_stays_in_the_anchored_dir_after_a_path_swap() {
        let root = temp_dir("live-marker-path-swap");
        let data = root.join("data");
        let pinned = root.join("data-pinned");
        let swap_source = root.join("swap-data");
        fs::create_dir_all(&data).expect("real data dir");
        fs::create_dir_all(&swap_source).expect("swap data dir");

        let anchor = open_anchored_dir(&data).expect("anchored handle");

        // Swap the whole directory: `root/data` now names the swap directory,
        // while the open handle still pins the original `root/data-pinned`.
        fs::rename(&data, &pinned).expect("move pinned dir away");
        fs::rename(&swap_source, &data).expect("swap other dir into place");

        let result = write_marker(&anchor);

        let pinned_marker = pinned.join(LIVE_INSTALL_MARKER_FILE);
        let swapped_marker = data.join(LIVE_INSTALL_MARKER_FILE);
        assert!(
            !swapped_marker.exists(),
            "the marker must never be created in the swapped target"
        );
        match result {
            Ok(()) => {
                assert_eq!(
                    fs::read_to_string(&pinned_marker).expect("marker in the pinned dir"),
                    LIVE_INSTALL_MARKER_BODY,
                    "the marker must be written in the handle-pinned directory"
                );
            }
            Err(error) => {
                assert!(
                    !pinned_marker.exists(),
                    "a rejected write must not leave a marker: {error}"
                );
            }
        }

        drop(anchor);
        fs::remove_dir_all(&root).ok();
    }

    /// Deterministic reproduction of the check-to-use gap the old
    /// `create_dir_all` had: the deepest existing ancestor is verified and
    /// pinned, then its path is swapped before the missing components are
    /// created. Every component must be created under the pinned handle and
    /// nothing may appear in the swapped target.
    #[test]
    fn create_dir_all_anchored_creates_only_under_the_pinned_ancestor_after_a_swap() {
        let root = temp_dir("live-marker-create-swap");
        let real_parent = root.join("real-parent");
        let decoy_parent = root.join("decoy-parent");
        fs::create_dir_all(&real_parent).expect("real parent");
        fs::create_dir_all(&decoy_parent).expect("decoy parent");

        let target = real_parent.join("nested").join("data");
        let (anchor, missing) = plan_missing_dir_chain(&target).expect("plan anchored creation");
        assert_eq!(
            missing,
            vec![
                std::ffi::OsString::from("nested"),
                std::ffi::OsString::from("data")
            ]
        );

        // Swap after the walk verified and anchored the existing ancestor.
        let pinned = root.join("real-parent-pinned");
        fs::rename(&real_parent, &pinned).expect("move pinned parent");
        fs::rename(&decoy_parent, &real_parent).expect("swap decoy parent into place");

        let mut current = anchor;
        for name in missing {
            current = create_child_dir_anchored(&current, &name).expect("anchored component");
        }
        drop(current);

        assert!(pinned.join("nested").join("data").is_dir());
        assert!(
            !real_parent.join("nested").exists(),
            "no directory may be created in the swapped target"
        );
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn live_install_marker_is_a_regular_file_and_idempotent() {
        let dir = temp_dir("live-marker");
        ensure_live_install_marker(&dir).expect("write marker");
        let marker = dir.join(LIVE_INSTALL_MARKER_FILE);
        let metadata = fs::symlink_metadata(&marker).expect("marker metadata");
        assert!(metadata.is_file());
        assert!(!is_link_like(&metadata));
        let body = fs::read_to_string(&marker).expect("marker body");
        assert_eq!(body, LIVE_INSTALL_MARKER_BODY);
        // A second launch must not rewrite or fail on its own regular file.
        ensure_live_install_marker(&dir).expect("idempotent marker");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn live_install_marker_rejects_non_regular_paths_instead_of_writing_through_them() {
        let dir = temp_dir("live-marker-guard");
        let marker = dir.join(LIVE_INSTALL_MARKER_FILE);

        // A directory at the marker path must fail closed, not count as "present".
        fs::create_dir(&marker).expect("directory marker");
        assert!(ensure_live_install_marker(&dir).is_err());
        fs::remove_dir(&marker).expect("remove directory marker");

        // A pre-placed file symlink must not redirect the marker write.
        let outside = dir.join("outside-marker.json");
        fs::write(&outside, "do not touch").expect("outside file");
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&outside, &marker).is_ok();
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_file(&outside, &marker).is_ok();
        if linked {
            assert!(ensure_live_install_marker(&dir).is_err());
            assert_eq!(fs::read_to_string(&outside).unwrap(), "do not touch");
            assert!(fs::symlink_metadata(&marker).unwrap().file_type().is_symlink());
        }
        fs::remove_dir_all(&dir).ok();
    }

    /// Deterministic reproduction of the containment-failure race: our created
    /// file is moved away and an unrelated file is swapped into the marker
    /// path before cleanup runs. Handle-bound cleanup must delete only the file
    /// object it created; the swapped file must survive.
    #[cfg(windows)]
    #[test]
    fn live_install_marker_cleanup_does_not_delete_a_swapped_file() {
        let root = temp_dir("live-marker-swap");
        let marker = root.join(LIVE_INSTALL_MARKER_FILE);
        let anchor = open_anchored_dir(&root).expect("anchored handle");
        let (file, deletable) =
            create_marker_file_relative(&anchor).expect("create marker handle");
        assert!(deletable, "tests must exercise the handle-bound delete path");

        // The swap: the created file becomes a different name and an unrelated
        // file takes over the marker path.
        let moved = root.join("created-by-us.json");
        fs::rename(&marker, &moved).expect("move created file");
        fs::write(&marker, "unrelated file").expect("unrelated file at marker path");

        delete_created_marker(&file).expect("remark the created handle for deletion");
        drop(file);

        // Only the created file object went away.
        assert_eq!(
            fs::read_to_string(&marker).expect("swapped file survives"),
            "unrelated file"
        );
        assert!(!moved.exists(), "handle-bound cleanup removes its own file");
        fs::remove_dir_all(&root).ok();
    }

    #[cfg(windows)]
    #[test]
    fn tcp_table_rows_are_bounded_by_the_returned_buffer() {
        let offset = std::mem::offset_of!(
            windows_sys::Win32::NetworkManagement::IpHelper::MIB_TCPTABLE_OWNER_PID,
            table
        );
        let row = std::mem::size_of::<
            windows_sys::Win32::NetworkManagement::IpHelper::MIB_TCPROW_OWNER_PID,
        >();
        assert_eq!(bounded_row_count(offset, 0, offset, row), Some(0));
        assert_eq!(bounded_row_count(offset + row * 2, 2, offset, row), Some(2));
        // Truncated/garbage tables must fail closed instead of reading past the buffer.
        assert_eq!(bounded_row_count(offset + row, 2, offset, row), None);
        assert_eq!(bounded_row_count(offset - 1, 1, offset, row), None);
        assert_eq!(bounded_row_count(offset, 1, offset, 0), None);
    }

    #[test]
    fn node_command_strips_node_and_openssl_environment() {
        let node_probe = "NODE_CHUNK18_PROBE";
        let openssl_probe = "OPENSSL_CHUNK18_PROBE";
        env::set_var(node_probe, "1");
        env::set_var(openssl_probe, "1");
        let command = node_command(Path::new("node"));
        env::remove_var(node_probe);
        env::remove_var(openssl_probe);

        let removed: Vec<String> = command
            .get_envs()
            .filter(|(_, value)| value.is_none())
            .map(|(name, _)| name.to_string_lossy().into_owned())
            .collect();
        assert!(removed.iter().any(|name| name == node_probe));
        assert!(removed.iter().any(|name| name == openssl_probe));
    }

    #[cfg(windows)]
    #[test]
    fn version_query_reads_a_short_lived_child() {
        let mut command = Command::new("cmd");
        command
            .args(["/C", "echo v22.11.0"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped());
        let version = query_version_output(command, Duration::from_secs(5));
        assert_eq!(version.as_deref(), Some("v22.11.0"));
    }

    #[cfg(windows)]
    #[test]
    fn version_query_kills_a_child_that_exceeds_the_deadline() {
        let mut command = Command::new("cmd");
        command
            .args(["/C", "ping -n 5 127.0.0.1 >nul & echo v22.11.0"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped());
        let started = Instant::now();
        assert!(query_version_output(command, Duration::from_millis(150)).is_none());
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "a hung node --version must not stall startup; deadline plus bounded cleanup is 150 ms + 200 ms"
        );
    }

    /// regression: child หลัก spawn descendant ที่สืบทอด stdout แล้ว exit ทันที
    /// การอ่าน stdout แบบไม่มี deadline (read_to_string) จะค้างจนกว่า descendant จะจบ
    #[cfg(windows)]
    #[test]
    fn version_query_returns_when_a_descendant_keeps_stdout_open() {
        let mut command = Command::new("cmd");
        command
            .args(["/C", "start /B ping -n 6 127.0.0.1 & echo v22.11.0"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped());
        let started = Instant::now();
        let version = query_version_output(command, Duration::from_millis(300));
        let elapsed = started.elapsed();

        assert!(
            version.is_none(),
            "a probe whose stdout stays open past the deadline must fail"
        );
        assert!(
            elapsed < Duration::from_secs(2),
            "probe must not wait for a descendant holding stdout; took {elapsed:?}"
        );
    }

    #[test]
    fn packaged_backend_requires_complete_resources_in_the_bundle() {
        let dir = temp_dir("packaged-backend");
        let legacy = dir.join("dist");
        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("server.js"), "// unbundled").unwrap();
        assert!(bundled_server_entry(Some(&dir)).is_none());
        assert!(bundled_server_entry(None).is_none());

        let bundle = dir.join("server");
        fs::create_dir_all(bundle.join("dist")).unwrap();
        let entry = bundle.join("dist").join("server.js");
        fs::write(&entry, "// bundled").unwrap();
        assert!(bundled_server_entry(Some(&dir)).is_none());
        fs::create_dir_all(bundle.join("public")).unwrap();
        fs::write(bundle.join("public").join("index.html"), "").unwrap();
        fs::write(bundle.join("package.json"), "{}").unwrap();
        assert_eq!(bundled_server_entry(Some(&dir)), Some(entry));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn node_runtime_does_not_spawn_with_relative_executable_paths() {
        assert!(candidate_node_paths()
            .iter()
            .all(|candidate| candidate.is_absolute()));
        let node = NodeInfo {
            program: PathBuf::from("node"),
            version: "v22.0.0".into(),
            major: 22,
        };
        let dir = temp_dir("relative-node-path");
        let entry = dir.join("server.js");
        fs::write(&entry, "").unwrap();
        let error = spawn_server(&node, &entry, 0, &dir).expect_err("relative node path");
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn reads_snapshot_from_settings() {
        let dir = temp_dir("settings");
        let settings = serde_json::json!({
            "server": { "port": 4123, "bindHost": "127.0.0.1" },
            "remoteAccess": {
                "mode": "tailscale-funnel",
                "tailscaleFunnel": { "url": "https://example-node.example.ts.net" },
                "tailscaleServe": { "url": "https://serve.example.ts.net" },
                "cloudflareTunnel": { "configured": false, "hostname": "", "tunnelName": "" }
            }
        });
        fs::write(dir.join("settings.json"), settings.to_string()).expect("write settings");

        let snapshot = read_remote_access_snapshot(&dir);
        assert_eq!(snapshot.mode, "tailscale-funnel");
        assert_eq!(snapshot.port, 4123);
        assert_eq!(
            snapshot.active_url.as_deref(),
            Some("https://example-node.example.ts.net")
        );

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn missing_or_corrupt_settings_falls_back_to_off() {
        let dir = temp_dir("corrupt");
        assert_eq!(
            read_remote_access_snapshot(&dir),
            RemoteAccessSnapshot::off()
        );

        fs::write(dir.join("settings.json"), "{not json").expect("write settings");
        assert_eq!(
            read_remote_access_snapshot(&dir),
            RemoteAccessSnapshot::off()
        );

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn cloudflare_url_gets_https_scheme() {
        let settings = serde_json::json!({
            "remoteAccess": {
                "mode": "cloudflare-tunnel",
                "cloudflareTunnel": { "hostname": "console.example.com" }
            }
        });
        assert_eq!(
            active_url_for_settings(&settings, "cloudflare-tunnel").as_deref(),
            Some("https://console.example.com")
        );
    }

    #[test]
    fn off_mode_has_no_active_url() {
        let settings = serde_json::json!({
            "remoteAccess": { "mode": "off", "tailscaleFunnel": { "url": "https://example.ts.net" } }
        });
        assert_eq!(active_url_for_settings(&settings, "off"), None);
    }

    #[test]
    fn health_payload_requires_own_port_and_loopback_host() {
        let good = "{\"ok\":true,\"version\":\"2.0.0\",\"port\":3000,\"bindHost\":\"127.0.0.1\"}";
        assert!(health_payload_ok(good, 3000));

        assert!(!health_payload_ok("{\"ok\":false,\"port\":3000}", 3000));
        assert!(!health_payload_ok("<html>", 3000));
        // เซิร์ฟเวอร์อื่นบนพอร์ตเดียวกัน (port ไม่ตรง หรือ bindHost ไม่ใช่ loopback)
        assert!(!health_payload_ok(good, 3123));
        assert!(!health_payload_ok(
            "{\"ok\":true,\"port\":3000,\"bindHost\":\"0.0.0.0\"}",
            3000
        ));
        // ไม่มีฟิลด์ port/bindHost = ไม่ใช่ Backend ของเรา
        assert!(!health_payload_ok("{\"ok\":true}", 3000));
    }

    #[test]
    fn decodes_chunked_json_body() {
        let body = "{\"ok\":true,\"port\":3000,\"bindHost\":\"127.0.0.1\"}";
        let (first, second) = body.split_at(10);
        let encoded = format!(
            "{:x}\r\n{}\r\n{:x}\r\n{}\r\n0\r\n\r\n",
            first.len(),
            first,
            second.len(),
            second
        );
        let decoded = decode_chunked(encoded.as_bytes()).expect("chunked body");
        let text = String::from_utf8(decoded).expect("utf8");
        assert!(health_payload_ok(&text, 3000));
    }

    #[test]
    fn parses_chunked_health_response() {
        let body = b"{\"ok\":true,\"port\":3000,\"bindHost\":\"127.0.0.1\"}";
        let chunk = format!("{:x}", body.len());
        let mut raw = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n".to_vec();
        raw.extend_from_slice(chunk.as_bytes());
        raw.extend_from_slice(b"\r\n");
        raw.extend_from_slice(body);
        raw.extend_from_slice(b"\r\n0\r\n\r\n");
        assert!(parse_health_response(&raw, 3000));
        assert!(!parse_health_response(&raw, 3999));
    }

    #[test]
    fn health_check_accepts_content_length_mock_server() {
        use std::io::{Read as _, Write as _};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback mock");
        let port = listener.local_addr().expect("local addr").port();

        let server = std::thread::spawn(move || {
            for _ in 0..1 {
                let Ok((mut stream, _peer)) = listener.accept() else {
                    return;
                };
                let mut buffer = [0_u8; 1024];
                let _ = stream.read(&mut buffer);
                let body =
                    format!("{{\"ok\":true,\"mode\":\"desktop\",\"port\":{port},\"bindHost\":\"127.0.0.1\"}}");
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });

        assert!(health_check_once(port));
        server.join().ok();
    }

    #[test]
    fn health_check_decodes_real_node_chunked_response() {
        let dir = temp_dir("node-chunked");
        let port_file = dir.join("port.txt");
        let script = "const http=require('http');const fs=require('fs');const s=http.createServer((req,res)=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:true,version:'2.0.0',mode:'desktop',port:s.address().port,bindHost:'127.0.0.1'}));});s.listen(0,'127.0.0.1',()=>fs.writeFileSync(process.argv[1],String(s.address().port)));";

        let child = Command::new("node")
            .arg("-e")
            .arg(script)
            .arg(&port_file)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        let Ok(child) = child else {
            eprintln!("skip: node not available on PATH");
            return;
        };

        let mut port: Option<u16> = None;
        for _ in 0..100 {
            if let Ok(text) = fs::read_to_string(&port_file) {
                if let Ok(value) = text.trim().parse::<u16>() {
                    port = Some(value);
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }

        let Some(port) = port else {
            let mut child = child;
            let _ = child.kill();
            let _ = child.wait();
            fs::remove_dir_all(&dir).ok();
            panic!("node did not start the chunked mock backend");
        };

        assert!(
            health_check_once(port),
            "chunked HTTP response from a real Node server must be decoded"
        );

        let slot = Mutex::new(Some(child.into()));
        assert_eq!(
            wait_for_backend(&slot, port, Duration::from_secs(3)),
            HealthWait::Ready
        );

        let mut guard = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        stop_child(&mut guard);
        drop(guard);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn wait_for_backend_reports_child_exit() {
        let child = Command::new(if cfg!(windows) { "cmd" } else { "sh" })
            .arg(if cfg!(windows) { "/C" } else { "-c" })
            .arg("exit 3")
            .spawn()
            .expect("spawn short-lived child");
        let slot = Mutex::new(Some(child.into()));

        let result = wait_for_backend(&slot, 1, Duration::from_secs(2));
        match result {
            HealthWait::ChildExited(code) => assert_eq!(code, Some(3)),
            other => panic!("expected ChildExited, got {other:?}"),
        }
    }

    #[test]
    fn port_check_rejects_a_listening_socket() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback listener");
        let port = listener.local_addr().expect("local addr").port();

        let error = ensure_port_available(port).expect_err("busy port must be rejected");
        assert_eq!(error.kind(), std::io::ErrorKind::AddrInUse);

        drop(listener);
        ensure_port_available(port).expect("port must be free after the listener closed");
    }

    #[test]
    fn spawn_server_fails_fast_when_port_is_occupied() {
        // listener แปลกปลอมยึดพอร์ตไว้ก่อน (จำลอง `npm start` ที่ค้างอยู่)
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind foreign listener");
        let port = listener.local_addr().expect("local addr").port();

        let dir = temp_dir("busy-port");
        let node = NodeInfo {
            program: PathBuf::from("definitely-not-a-real-node-binary"),
            version: "v22.0.0".to_string(),
            major: 22,
        };

        // ต้องล้มเหลวก่อนสั่ง spawn (ถ้า spawn ก่อนจะได้ NotFound ไม่ใช่ AddrInUse)
        let error = spawn_server(&node, &dir.join("server.js"), port, &dir)
            .expect_err("spawn must fail on an occupied port");
        assert_eq!(error.kind(), std::io::ErrorKind::AddrInUse);

        drop(listener);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    #[cfg(windows)]
    fn listening_port_owner_matches_the_listener_process() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback listener");
        let port = listener.local_addr().expect("local addr").port();

        assert_eq!(
            listening_port_owner(port),
            PortOwner::Owned(std::process::id())
        );
        drop(listener);
    }

    /// regression: wildcard (0.0.0.0) และ LAN interface ต้องไม่ถูกมองว่าเป็นเจ้าของพอร์ต
    /// loopback แม้พอร์ตจะตรง; ไม่ต้อง bind socket จริงเพื่อไม่ให้ Windows Firewall ถาม inbound
    #[test]
    #[cfg(windows)]
    fn loopback_listener_rows_reject_wildcard_and_lan_addresses() {
        let loopback = u32::from_ne_bytes([127, 0, 0, 1]);
        let wildcard = 0_u32;
        let lan = u32::from_ne_bytes([192, 168, 1, 10]);

        assert!(is_loopback_listener_row(3000, loopback, 3000));
        assert!(!is_loopback_listener_row(3000, wildcard, 3000));
        assert!(!is_loopback_listener_row(3000, lan, 3000));
        assert!(!is_loopback_listener_row(3001, loopback, 3000));
    }

    /// fixture ที่เปิด socket ต้องผูก loopback เท่านั้น (กัน firewall prompt จาก wildcard/LAN)
    #[test]
    fn test_fixtures_bind_loopback_only() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback listener");
        let address = listener.local_addr().expect("local addr");
        assert!(address.ip().is_loopback(), "fixture bound {address}");
    }

    /// regression: เซิร์ฟเวอร์แปลกปลอมยึดพอร์ตและตอบ health ถูกต้อง
    /// แต่ child ของเราตายด้วย EADDRINUSE -> ต้องไม่รายงาน Ready (ห้ามเปิดหน้าต่างไปเกาะ)
    #[test]
    #[cfg(windows)]
    fn foreign_listener_on_port_is_never_accepted() {
        use std::sync::atomic::AtomicBool;
        use std::sync::Arc;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind foreign mock");
        let port = listener.local_addr().expect("local addr").port();
        listener
            .set_nonblocking(true)
            .expect("nonblocking foreign mock");

        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);
        let server = std::thread::spawn(move || {
            while !stop_flag.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _peer)) => {
                        let mut buffer = [0_u8; 1024];
                        let _ = stream.set_read_timeout(Some(Duration::from_millis(200)));
                        let _ = stream.read(&mut buffer);
                        let body = format!(
                            "{{\"ok\":true,\"version\":\"2.0.0\",\"mode\":\"desktop\",\"port\":{port},\"bindHost\":\"127.0.0.1\"}}"
                        );
                        let response = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.write_all(response.as_bytes());
                    }
                    Err(ref error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });

        // เซิร์ฟเวอร์แปลกปลอมตอบ health ได้จริง (payload ถูกต้องครบทุกฟิลด์)
        assert!(health_check_once(port), "foreign mock must answer health");
        // แต่เจ้าของพอร์ตไม่ใช่ process ที่เราจะ spawn
        match listening_port_owner(port) {
            PortOwner::Owned(pid) => assert_eq!(pid, std::process::id()),
            other => panic!("expected the foreign listener owner, got {other:?}"),
        }

        // child ที่ยังไม่ตายทันที แล้ว exit 1 (จำลอง node ที่ชน EADDRINUSE)
        let child = Command::new("cmd")
            .args(["/C", "ping -n 2 127.0.0.1 >nul & exit 1"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn short-lived child");
        let slot = Mutex::new(Some(child.into()));

        let result = wait_for_backend(&slot, port, Duration::from_secs(8));
        stop.store(true, Ordering::SeqCst);
        server.join().ok();

        match result {
            HealthWait::ChildExited(code) => assert_eq!(code, Some(1)),
            other => panic!("must not attach to a foreign listener, got {other:?}"),
        }
    }

    #[test]
    #[cfg(windows)]
    fn spawns_node_with_verbatim_script_path() {
        let Ok(node) = find_node() else {
            eprintln!("skip: Node 22+ not available in the standard installation directory");
            return;
        };
        let dir = temp_dir("verbatim");
        let dist = dir.join("dist");
        fs::create_dir_all(&dist).expect("create dist");
        let entry = dist.join("server.js");
        fs::write(
            &entry,
            "require('fs').writeFileSync('probe-ran.txt','ok');setInterval(()=>{},1000);",
        )
        .expect("write probe script");

        let verbatim = PathBuf::from(format!(r"\\?\{}", entry.display()));
        let mut child = spawn_server(&node, &verbatim, 0, &dir).expect("spawn node");
        let marker = dir.join("probe-ran.txt");

        let mut ran = false;
        for _ in 0..60 {
            if marker.exists() {
                ran = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let alive = child.try_wait().ok().flatten().is_none();
        let _ = child.kill();
        let _ = child.wait();

        assert!(
            alive,
            "node exited immediately instead of running the script"
        );
        assert!(ran, "node did not run the verbatim (\\\\?\\) script path");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    #[cfg(windows)]
    fn simplify_path_removes_verbatim_prefix() {
        let verbatim = PathBuf::from(r"\\?\C:\temp\file.txt");
        let simplified = simplify_path(&verbatim);
        assert_eq!(simplified, PathBuf::from(r"C:\temp\file.txt"));
        assert!(!simplified.to_string_lossy().starts_with(r"\\?\"));
    }

    #[test]
    fn reset_cli_entry_rejects_relative_and_missing_paths() {
        assert!(reset_cli_entry(Path::new("dist/server.js")).is_none());
        let dir = temp_dir("reset-cli-missing");
        let server_js = dir.join("dist").join("server.js");
        fs::create_dir_all(server_js.parent().unwrap()).unwrap();
        fs::write(&server_js, "").unwrap();
        assert!(reset_cli_entry(&server_js).is_none());

        let cli_js = dir.join("dist").join("reset-password-cli.js");
        fs::write(&cli_js, "").unwrap();
        assert_eq!(reset_cli_entry(&server_js), Some(simplify_path(&cli_js)));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn run_reset_password_cli_rejects_relative_node_path() {
        let dir = temp_dir("reset-cli-rel-node");
        let dist = dir.join("dist");
        fs::create_dir_all(&dist).unwrap();
        let server_js = dist.join("server.js");
        fs::write(&server_js, "").unwrap();
        fs::write(dist.join("reset-password-cli.js"), "").unwrap();
        let node = NodeInfo {
            program: PathBuf::from("node"),
            version: "v22.0.0".into(),
            major: 22,
        };
        let err = run_reset_password_cli(&node, &server_js, &dir).expect_err("relative node");
        assert!(err.contains("พาธเต็ม"));
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn run_reset_password_cli_resets_and_enforces_cooldown() {
        let Ok(node) = find_node() else {
            eprintln!("skip: Node 22+ not available in the standard installation directory");
            return;
        };
        let repo_root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let server_js = repo_root.join("dist").join("server.js");
        if reset_cli_entry(&server_js).is_none() {
            eprintln!("skip: dist/reset-password-cli.js not built yet");
            return;
        }
        let dir = temp_dir("reset-cli-e2e");
        let settings = serde_json::json!({
            "schemaVersion": 2,
            "optionsPath": dir.join("options.json"),
            "sundayThresholdsPath": dir.join("thresholds.json"),
            "sundayLatestReadingPath": dir.join("latest.json"),
            "coordinatorProvider": "claude",
            "passwordHash": "a".repeat(128),
            "passwordSalt": "b".repeat(32),
            "auth": { "requirePasswordOnPc": false },
            "server": { "port": 3000, "bindHost": "127.0.0.1" },
            "remoteAccess": {
                "mode": "off",
                "preferredMode": "tailscale-funnel",
                "tailscaleFunnel": { "url": "" },
                "tailscaleServe": { "url": "" },
                "cloudflareTunnel": { "configured": false, "hostname": "", "tunnelName": "", "accessConfigured": false }
            },
            "desktop": { "autoStart": true, "minimizeToTray": true, "autoCheckUpdates": true },
            "globalBlocked": []
        });
        fs::write(dir.join("settings.json"), settings.to_string()).unwrap();
        fs::write(
            dir.join("devices.json"),
            serde_json::json!({
                "schemaVersion": 1,
                "devices": [{
                    "id": "dev-keep",
                    "name": "มือถือ",
                    "tokenHash": "c".repeat(64),
                    "createdAt": "2026-11-28T00:00:00.000Z",
                    "lastUsedAt": "2026-11-28T00:00:00.000Z",
                    "userAgentSummary": "Android"
                }]
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("sessions.json"),
            serde_json::json!({
                "schemaVersion": 1,
                "sessions": [{
                    "tokenHash": "d".repeat(64),
                    "createdAt": 1000,
                    "expiresAt": 9999999999999_u64,
                    "rememberMe": false,
                    "clientType": "web",
                    "label": "test"
                }]
            })
            .to_string(),
        )
        .unwrap();

        let first = run_reset_password_cli(&node, &server_js, &dir).expect("first reset");
        assert_eq!(first.exit_code, 0);
        assert!(first.ok);
        assert_eq!(first.revoked_session_count, Some(1));

        // ตรวจว่า password ถูกลบ, requirePasswordOnPc กลับเป็น true, sessions ว่าง และ devices อยู่ครบ
        let after_settings: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.join("settings.json")).unwrap()).unwrap();
        assert!(after_settings.get("passwordHash").is_none());
        assert_eq!(after_settings["auth"]["requirePasswordOnPc"], true);
        let after_devices: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.join("devices.json")).unwrap()).unwrap();
        assert_eq!(after_devices["devices"].as_array().unwrap().len(), 1);
        let after_sessions: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.join("sessions.json")).unwrap()).unwrap();
        assert_eq!(after_sessions["sessions"].as_array().unwrap().len(), 0);

        // รีเซ็ตซ้ำทันทีต้องติด cooldown (exit code 4)
        let second = run_reset_password_cli(&node, &server_js, &dir).expect("second reset");
        assert_eq!(second.exit_code, 4);
        assert!(!second.ok);
        assert_eq!(second.code.as_deref(), Some("RESET_RATE_LIMITED"));

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn restart_port_preserves_existing_listen_port_over_staged_settings_port() {
        assert_eq!(restart_port(3000, 4567), 3000);
        assert_eq!(restart_port(4123, 3000), 4123);
        assert_eq!(restart_port(0, 4567), 4567);
        assert_eq!(restart_port(0, 0), DEFAULT_PORT);
    }

    #[test]
    fn tray_reset_recovers_stranded_settings_lock_and_restarts_on_existing_port() {
        let Ok(node) = find_node() else {
            eprintln!("skip: Node 22+ not available in the standard installation directory");
            return;
        };
        let repo_root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
        let server_js = repo_root.join("dist").join("server.js");
        if reset_cli_entry(&server_js).is_none() {
            eprintln!("skip: dist/reset-password-cli.js not built yet");
            return;
        }
        let dir = temp_dir("tray-stale-lock-restart");
        // จองพอร์ต loopback ชั่วคราวแล้วปล่อยเพื่อจำลองพอร์ตที่เซิร์ฟเวอร์เดิมฟังอยู่จริง
        let probe = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral loopback");
        let existing_port = probe.local_addr().expect("local addr").port();
        drop(probe);

        // settings.json มี staged port ต่างจาก existing_port
        let staged_port = if existing_port == 54321 { 54322 } else { 54321 };
        let settings = serde_json::json!({
            "schemaVersion": 2,
            "optionsPath": dir.join("options.json"),
            "sundayThresholdsPath": dir.join("thresholds.json"),
            "sundayLatestReadingPath": dir.join("latest.json"),
            "coordinatorProvider": "claude",
            "passwordHash": "a".repeat(128),
            "passwordSalt": "b".repeat(32),
            "auth": { "requirePasswordOnPc": true },
            "server": { "port": staged_port, "bindHost": "127.0.0.1" },
            "remoteAccess": {
                "mode": "off",
                "preferredMode": "tailscale-funnel",
                "tailscaleFunnel": { "url": "" },
                "tailscaleServe": { "url": "" },
                "cloudflareTunnel": { "configured": false, "hostname": "", "tunnelName": "", "accessConfigured": false }
            },
            "desktop": { "autoStart": true, "minimizeToTray": true, "autoCheckUpdates": true },
            "globalBlocked": []
        });
        fs::write(dir.join("settings.json"), settings.to_string()).unwrap();

        // จำลอง child process ที่กำลังถือ settings.lock แล้วถูก Tray เรียก stop_child ทันที
        let child = node_command(&node.program)
            .args(["-e", "setInterval(()=>{}, 1000)"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn lock holder");
        let holder_pid = child.id();
        fs::write(
            dir.join("settings.lock"),
            serde_json::json!({ "pid": holder_pid, "token": "dead-holder", "createdAt": 1000 }).to_string(),
        )
        .unwrap();

        let mut slot = Some(child.into());
        stop_child(&mut slot);
        assert!(dir.join("settings.lock").exists(), "stranded lockfile remains after forced kill");

        // CLI ต้องกู้คืน stale settings.lock ของ child ที่ตายแล้วได้และรีเซ็ตสำเร็จ (exit 0)
        let outcome = run_reset_password_cli(&node, &server_js, &dir).expect("reset after stop_child");
        assert_eq!(outcome.exit_code, 0);
        assert!(outcome.ok);
        assert!(!dir.join("settings.lock").exists(), "settings.lock cleaned up after reset");

        // รีสตาร์ทต้องใช้พอร์ตเดิม existing_port ไม่ใช่ staged_port ใน settings.json
        let snapshot = read_remote_access_snapshot(&dir);
        assert_eq!(snapshot.port, staged_port);
        let chosen_port = restart_port(existing_port, snapshot.port);
        assert_eq!(chosen_port, existing_port);

        let restarted = spawn_server(&node, &server_js, chosen_port, &dir).expect("restart on existing port");
        let restart_slot = Mutex::new(Some(restarted));
        assert_eq!(
            wait_for_backend(&restart_slot, chosen_port, Duration::from_secs(5)),
            HealthWait::Ready
        );
        let mut guard = restart_slot.lock().unwrap_or_else(|p| p.into_inner());
        stop_child(&mut guard);
        drop(guard);
        fs::remove_dir_all(&dir).ok();
    }

    /// ค่าคงที่ฝั่ง shell ต้องไม่หลุดจาก deadline ของ stager ฝั่ง Node:
    /// HEALTH_TIMEOUT ต้องยาวกว่า 60 วิ + 5 วิ + margin และค่าที่อ่านจาก store.ts
    /// ต้องตรงกับที่ประกาศไว้ในไฟล์นี้
    #[test]
    fn startup_budget_covers_the_node_stager_deadline() {
        assert!(
            HEALTH_TIMEOUT > NATIVE_STAGER_TIMEOUT + NATIVE_STAGER_KILL_WAIT,
            "the shell must wait longer than the Node stager deadline plus its kill wait"
        );
        assert!(
            HEALTH_TIMEOUT
                >= NATIVE_STAGER_TIMEOUT + NATIVE_STAGER_KILL_WAIT + HEALTH_STARTUP_MARGIN
        );

        let store_path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("src-tauri must live inside the repository")
            .join("src")
            .join("store.ts");
        let source = fs::read_to_string(&store_path).expect("read src/store.ts");
        let node_ms = |name: &str| -> u128 {
            let needle = format!("const {name} = ");
            let rest = source
                .split(&needle)
                .nth(1)
                .unwrap_or_else(|| panic!("{name} missing from src/store.ts"));
            rest.split(';')
                .next()
                .expect("constant has no terminator")
                .trim()
                .replace('_', "")
                .parse()
                .unwrap_or_else(|_| panic!("{name} is not a plain integer"))
        };
        assert_eq!(
            node_ms("NATIVE_STAGER_TIMEOUT_MS"),
            NATIVE_STAGER_TIMEOUT.as_millis(),
            "shell stager deadline must match src/store.ts"
        );
        assert_eq!(
            node_ms("NATIVE_STAGER_KILL_WAIT_MS"),
            NATIVE_STAGER_KILL_WAIT.as_millis(),
            "shell stager kill wait must match src/store.ts"
        );
    }

    fn free_loopback_port() -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral loopback");
        let port = listener.local_addr().expect("local addr").port();
        drop(listener);
        port
    }

    #[cfg(windows)]
    fn process_is_alive(pid: u32) -> bool {
        use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };

        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            return false;
        }
        let mut code = 0_u32;
        let queried = unsafe { GetExitCodeProcess(handle, &mut code) };
        unsafe { CloseHandle(handle) };
        queried != 0 && code == STILL_ACTIVE as u32
    }

    #[cfg(windows)]
    fn read_pid_when_written(file: &Path) -> Option<u32> {
        for _ in 0..200 {
            if let Ok(text) = fs::read_to_string(file) {
                if let Ok(pid) = text.trim().parse::<u32>() {
                    return Some(pid);
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        None
    }

    /// จำลอง backend ที่ค้าง: PowerShell ถือชีวิตอยู่และ spawn ping เป็น grandchild
    /// แล้วเขียน PID ของ grandchild ลงไฟล์ เพื่อให้เทสต์ตรวจได้ว่าทั้ง tree ตายจริง
    #[cfg(windows)]
    fn spawn_hung_tree(pid_file: &Path) -> Command {
        let script = format!(
            "$c = Start-Process -FilePath 'ping.exe' -ArgumentList '-n','120','127.0.0.1' -PassThru -WindowStyle Hidden; Set-Content -LiteralPath '{}' -Value $c.Id; Start-Sleep -Seconds 120",
            pid_file.display()
        );
        let mut command = Command::new("powershell.exe");
        command
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-Command",
                &script,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        command
    }

    /// shell ยอมแพ้หลัง health deadline: ต้องฆ่า Node และ stager grandchild
    /// ทั้ง tree และรอจนหายจริงก่อนคืน; ระหว่างที่ Node ยังไม่ตาย lock owner
    /// ยังไม่เป็น stale
    #[test]
    #[cfg(windows)]
    fn giving_up_on_the_backend_terminates_the_stager_tree() {
        let dir = temp_dir("hung-process-tree");
        let pid_file = dir.join("grandchild.pid");
        let managed =
            ManagedChild::spawn(spawn_hung_tree(&pid_file)).expect("spawn contained tree");
        let node_pid = managed.id();
        let grandchild_pid = read_pid_when_written(&pid_file).expect("grandchild pid was written");
        assert_ne!(node_pid, grandchild_pid);

        fs::write(
            dir.join("settings.lock"),
            serde_json::json!({ "pid": node_pid, "token": "hung-holder", "createdAt": 1000 })
                .to_string(),
        )
        .unwrap();

        let port = free_loopback_port();
        let slot = Mutex::new(Some(managed));
        assert_eq!(
            wait_for_backend(&slot, port, Duration::from_millis(600)),
            HealthWait::Timeout
        );
        // ยังไม่ยอมแพ้: Node ยังมีชีวิต จึงยังถือ lock อยู่ (ไม่ใช่ stale)
        assert!(
            process_is_alive(node_pid),
            "backend must still own the lock"
        );
        assert!(
            process_is_alive(grandchild_pid),
            "the stager tree is still running"
        );

        {
            let mut guard = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            stop_child(&mut guard);
        }

        assert!(
            !process_is_alive(node_pid),
            "Node must be gone when the shell gives up"
        );
        assert!(
            !process_is_alive(grandchild_pid),
            "no stager grandchild may survive the shell giving up"
        );
        // lockfile ยังค้าง (แบบ stranded) แต่ owner ตายแล้ว -- กู้คืนได้อย่างปลอดภัย
        assert!(dir.join("settings.lock").exists());
        fs::remove_dir_all(&dir).ok();
    }

    /// startup ที่ช้ากว่า 10 วิแบบปกติ (เช่น backup staging) ต้องไม่ถูกตัดที่งบเดิม:
    /// รอด้วย HEALTH_TIMEOUT จริงจน Ready และ tree ยังมีชีวิตครบก่อนถูกเก็บกวาด
    #[test]
    #[cfg(windows)]
    fn a_slow_but_normal_startup_is_not_cut_at_the_old_ten_second_budget() {
        let Ok(node) = find_node() else {
            eprintln!("skip: Node 22+ not available in the standard installation directory");
            return;
        };
        let dir = temp_dir("slow-normal-startup");
        let pid_file = dir.join("grandchild.pid");
        let port = free_loopback_port();
        let script = r#"const http=require('http');const fs=require('fs');const {spawn}=require('child_process');
const g=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
fs.writeFileSync(process.argv[1], String(g.pid));
setTimeout(()=>{const s=http.createServer((req,res)=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:true,version:'2.0.0',mode:'desktop',port:s.address().port,bindHost:'127.0.0.1'}));});s.listen(Number(process.argv[2]),'127.0.0.1');},10500);"#;

        let mut command = node_command(&node.program);
        command
            .arg("-e")
            .arg(script)
            .arg(&pid_file)
            .arg(port.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let managed = ManagedChild::spawn(command).expect("spawn slow backend tree");
        let node_pid = managed.id();
        let grandchild_pid =
            read_pid_when_written(&pid_file).expect("slow backend wrote the grandchild pid");

        let slot = Mutex::new(Some(managed));
        let started = Instant::now();
        let result = wait_for_backend(&slot, port, HEALTH_TIMEOUT);
        let elapsed = started.elapsed();

        assert_eq!(
            result,
            HealthWait::Ready,
            "a slow but normal startup must reach Ready under the new budget"
        );
        assert!(
            elapsed >= Duration::from_secs(10),
            "the mock must actually exceed the old 10 s cutoff; took {elapsed:?}"
        );
        assert!(
            elapsed < Duration::from_secs(30),
            "the wait must not use the whole stager budget; took {elapsed:?}"
        );
        assert!(
            process_is_alive(node_pid),
            "the slow backend must not be killed early"
        );
        assert!(
            process_is_alive(grandchild_pid),
            "the normal stager tree must not be killed early"
        );

        {
            let mut guard = slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            stop_child(&mut guard);
        }
        assert!(!process_is_alive(node_pid));
        assert!(!process_is_alive(grandchild_pid));
        fs::remove_dir_all(&dir).ok();
    }
}
