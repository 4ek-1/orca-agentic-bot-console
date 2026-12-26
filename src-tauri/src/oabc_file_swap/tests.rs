use super::{
    check_names, check_path, execute, invoke_win32, run_oabc_file_swap_cli, Reply, Request,
    FILE_SWAP_FLAG,
};
use serde_json::json;
use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use windows_sys::Win32::Storage::FileSystem::{
    GetShortPathNameW, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
};

struct TempRoot {
    root: PathBuf,
}

impl TempRoot {
    fn new(label: &str) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        let id = NEXT.fetch_add(1, Ordering::SeqCst);
        let root = std::env::temp_dir().join(format!(
            "orca-oabc-swap-{label}-{}-{nanos}-{id}",
            std::process::id()
        ));
        fs::create_dir_all(&root).expect("create disposable temp root");
        Self { root }
    }

    fn path(&self) -> &Path {
        &self.root
    }

    fn write(&self, relative: &str, bytes: &[u8]) -> PathBuf {
        let path = self.root.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create fixture parent");
        }
        fs::write(&path, bytes).expect("write fixture file");
        path
    }

    fn mkdir(&self, relative: &str) -> PathBuf {
        let path = self.root.join(relative);
        fs::create_dir_all(&path).expect("create fixture directory");
        path
    }
}

impl Drop for TempRoot {
    fn drop(&mut self) {
        let temp_base = std::env::temp_dir();
        let safe = self.root.starts_with(&temp_base)
            && self
                .root
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("orca-oabc-swap-"));
        if safe {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
}

fn swap(target: &str, stage: &str, kept: &str) -> Request {
    Request::Swap {
        target: target.to_string(),
        stage: stage.to_string(),
        kept: kept.to_string(),
    }
}

fn move_file(source: &str, destination: &str) -> Request {
    Request::Move {
        source: source.to_string(),
        destination: destination.to_string(),
    }
}

fn called(result: Reply) -> (i32, Option<i32>) {
    match result {
        Reply::Called { raw, last_error } => (raw, last_error),
        Reply::Rejected { reason } => panic!("expected called reply, got rejected: {reason}"),
    }
}

fn rejected(result: Reply) -> &'static str {
    match result {
        Reply::Rejected { reason } => reason,
        Reply::Called { raw, last_error } => {
            panic!("expected rejected reply, got called: {raw}/{last_error:?}")
        }
    }
}

fn create_junction(target: &Path, link: &Path) {
    let status = Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .expect("run mklink /J");
    assert!(status.success(), "mklink /J failed");
}

fn short_path(path: &Path) -> Option<PathBuf> {
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut buffer = vec![0u16; 1024];
    let length =
        unsafe { GetShortPathNameW(wide.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32) };
    if length == 0 || length as usize >= buffer.len() {
        return None;
    }
    buffer.truncate(length as usize);
    Some(PathBuf::from(OsString::from_wide(&buffer)))
}

fn short_relative(root: &Path, path: &Path) -> Option<String> {
    let short_root = short_path(root)?;
    let short_target = short_path(path)?;
    let relative = short_target.strip_prefix(&short_root).ok()?;
    Some(relative.to_string_lossy().replace('\\', "/"))
}

#[test]
fn protocol_has_two_commands_raw_results_and_rejects_unknown_fields() {
    let swap_request: Request =
        serde_json::from_str(r#"{"op":"swap","target":"a","stage":"b","kept":"c"}"#)
            .expect("parse swap request");
    assert!(matches!(swap_request, Request::Swap { .. }));
    let move_request: Request =
        serde_json::from_str(r#"{"op":"move","source":"a","destination":"b"}"#)
            .expect("parse move request");
    assert!(matches!(move_request, Request::Move { .. }));
    assert!(serde_json::from_str::<Request>(
        r#"{"op":"move","source":"a","destination":"b","extra":1}"#
    )
    .is_err());
    assert_eq!(
        serde_json::to_value(Reply::Called {
            raw: 0,
            last_error: Some(32),
        })
        .unwrap(),
        json!({ "kind": "called", "raw": 0, "last_error": 32 })
    );
    assert_eq!(
        serde_json::to_value(Reply::Called {
            raw: 1,
            last_error: None,
        })
        .unwrap(),
        json!({ "kind": "called", "raw": 1, "last_error": null })
    );
    assert_eq!(
        serde_json::to_value(Reply::Rejected { reason: "reparse" }).unwrap(),
        json!({ "kind": "rejected", "reason": "reparse" })
    );
}

#[test]
fn dispatch_runs_only_with_helper_flag_and_root_argument() {
    let plain = ["orca-console.exe".to_string(), "--minimized".to_string()];
    assert_eq!(run_oabc_file_swap_cli(&plain), None);
    let missing_root = ["orca-console.exe".to_string(), FILE_SWAP_FLAG.to_string()];
    assert_eq!(run_oabc_file_swap_cli(&missing_root), Some(1));
    let extra = [
        "orca-console.exe".to_string(),
        FILE_SWAP_FLAG.to_string(),
        "root".to_string(),
        "extra".to_string(),
    ];
    assert_eq!(run_oabc_file_swap_cli(&extra), Some(1));
}

#[test]
fn nested_swap_and_undo_keep_displaced_bytes_in_kept_folder() {
    let temp = TempRoot::new("nested");
    let target_rel = "skills/sample/SKILL.md";
    let stage_rel = "skills/sample/.oabc-swap-stage-first.part";
    let kept_rel = ".oabc-kept/checkpoint-1/2026-12-20T00-00-00Z-first.part";
    temp.mkdir(".oabc-kept/checkpoint-1");
    temp.write(target_rel, b"old");
    temp.write(stage_rel, b"new");

    let (raw, error) = called(execute(temp.path(), swap(target_rel, stage_rel, kept_rel)));
    assert_ne!(raw, 0);
    assert_eq!(error, None);
    assert_eq!(fs::read(temp.path().join(target_rel)).unwrap(), b"new");
    assert!(!temp.path().join(stage_rel).exists());
    assert_eq!(fs::read(temp.path().join(kept_rel)).unwrap(), b"old");

    let reverse_stage_rel = "skills/sample/.oabc-swap-stage-second.part";
    let reverse_kept_rel = ".oabc-kept/checkpoint-1/2026-12-20T00-00-01Z-second.part";
    temp.write(reverse_stage_rel, b"old");
    let (raw, error) = called(execute(
        temp.path(),
        swap(target_rel, reverse_stage_rel, reverse_kept_rel),
    ));
    assert_ne!(raw, 0);
    assert_eq!(error, None);
    assert_eq!(fs::read(temp.path().join(target_rel)).unwrap(), b"old");
    assert!(!temp.path().join(reverse_stage_rel).exists());
    assert_eq!(fs::read(temp.path().join(kept_rel)).unwrap(), b"old");
    assert_eq!(
        fs::read(temp.path().join(reverse_kept_rel)).unwrap(),
        b"new"
    );
}

#[test]
fn create_and_undo_use_no_overwrite_moves_into_and_out_of_kept_folder() {
    let temp = TempRoot::new("create");
    let source_rel = "memory/.oabc-swap-stage-new.part";
    let destination_rel = "memory/notes/new.md";
    temp.mkdir("memory/notes");
    temp.mkdir(".oabc-kept/checkpoint-2");
    temp.write(source_rel, b"created");

    let (raw, error) = called(execute(temp.path(), move_file(source_rel, destination_rel)));
    assert_ne!(raw, 0);
    assert_eq!(error, None);
    assert!(!temp.path().join(source_rel).exists());
    assert_eq!(
        fs::read(temp.path().join(destination_rel)).unwrap(),
        b"created"
    );

    let undo_kept_rel = ".oabc-kept/checkpoint-2/2026-12-20T00-00-02Z-undo.part";
    let (raw, error) = called(execute(
        temp.path(),
        move_file(destination_rel, undo_kept_rel),
    ));
    assert_ne!(raw, 0);
    assert_eq!(error, None);
    assert!(!temp.path().join(destination_rel).exists());
    assert_eq!(
        fs::read(temp.path().join(undo_kept_rel)).unwrap(),
        b"created"
    );
}

#[test]
fn open_without_delete_sharing_fails_with_32_and_leaves_all_files() {
    let temp = TempRoot::new("sharing");
    let target_rel = "skills/sample/SKILL.md";
    let stage_rel = "skills/sample/.oabc-swap-stage-sharing.part";
    let kept_rel = ".oabc-kept/checkpoint-3/2026-12-20T00-00-03Z-keep.part";
    temp.mkdir(".oabc-kept/checkpoint-3");
    let target = temp.write(target_rel, b"old");
    let stage = temp.write(stage_rel, b"new");
    let guard = OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .open(&target)
        .expect("hold target without delete sharing");

    let (raw, error) = called(execute(temp.path(), swap(target_rel, stage_rel, kept_rel)));
    assert_eq!(raw, 0);
    assert_eq!(error, Some(32));
    assert_eq!(fs::read(&target).unwrap(), b"old");
    assert_eq!(fs::read(&stage).unwrap(), b"new");
    assert!(!temp.path().join(kept_rel).exists());
    drop(guard);
}

#[test]
fn late_write_through_old_handle_lands_on_kept_file_not_new_target() {
    let temp = TempRoot::new("late-write");
    let target_rel = "skills/sample/SKILL.md";
    let stage_rel = "skills/sample/.oabc-swap-stage-late.part";
    let kept_rel = ".oabc-kept/checkpoint-4/2026-12-20T00-00-04Z-keep.part";
    temp.mkdir(".oabc-kept/checkpoint-4");
    let target = temp.write(target_rel, b"old");
    let stage = temp.write(stage_rel, b"new");
    let kept = temp.path().join(kept_rel);
    let mut handle = OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .open(&target)
        .expect("hold target with delete sharing");

    let (raw, error) = called(execute(temp.path(), swap(target_rel, stage_rel, kept_rel)));
    assert_ne!(raw, 0);
    assert_eq!(error, None);
    assert_eq!(fs::read(&target).unwrap(), b"new");
    assert!(!stage.exists());
    assert_eq!(fs::read(&kept).unwrap(), b"old");

    handle.set_len(0).expect("truncate old handle");
    handle.seek(SeekFrom::Start(0)).expect("seek old handle");
    handle
        .write_all(b"late handle write")
        .expect("write through old handle");
    handle.sync_all().expect("flush old handle");
    assert_eq!(fs::read(&kept).unwrap(), b"late handle write");
    assert_eq!(fs::read(&target).unwrap(), b"new");
}

#[test]
fn replacement_before_call_is_preserved_in_kept_file() {
    let temp = TempRoot::new("gap");
    let target_rel = "skills/sample/SKILL.md";
    let stage_rel = "skills/sample/.oabc-swap-stage-gap.part";
    let kept_rel = ".oabc-kept/checkpoint-5/2026-12-20T00-00-05Z-keep.part";
    temp.mkdir(".oabc-kept/checkpoint-5");
    let target = temp.write(target_rel, b"old");
    let stage = temp.write(stage_rel, b"new");
    let racer = temp.path().join("skills/sample/SKILL.md.racer");
    fs::write(&racer, b"race").expect("write racer");
    fs::rename(&racer, &target).expect("replace target before helper call");

    let (raw, error) = called(execute(temp.path(), swap(target_rel, stage_rel, kept_rel)));
    assert_ne!(raw, 0);
    assert_eq!(error, None);
    assert_eq!(fs::read(&target).unwrap(), b"new");
    assert!(!stage.exists());
    assert_eq!(fs::read(temp.path().join(kept_rel)).unwrap(), b"race");
}

#[test]
fn create_collision_is_rejected_before_move_without_overwriting() {
    let temp = TempRoot::new("create-race");
    let source_rel = "skills/sample/.oabc-swap-stage-create.part";
    let destination_rel = "skills/sample/created.md";
    let source = temp.write(source_rel, b"created");
    let destination = temp.write(destination_rel, b"existing");

    let reason = rejected(execute(temp.path(), move_file(source_rel, destination_rel)));
    assert_eq!(reason, "occupied");
    assert_eq!(fs::read(&source).unwrap(), b"created");
    assert_eq!(fs::read(&destination).unwrap(), b"existing");
}

#[test]
fn create_race_after_validation_is_refused_by_native_move() {
    let temp = TempRoot::new("create-race-native");
    let source_rel = "skills/sample/.oabc-swap-stage-create-race.part";
    let destination_rel = "skills/sample/created-race.md";
    let source = temp.write(source_rel, b"created");
    let (destination_path, source_path, kept) =
        check_names(temp.path(), destination_rel, source_rel, None).expect("preflight");
    assert!(kept.is_none());
    let destination = temp.write(destination_rel, b"appeared after check");

    let (raw, error) = called(invoke_win32(
        &destination_path,
        &source_path,
        kept.as_deref(),
    ));
    assert_eq!(raw, 0);
    assert!(
        matches!(error, Some(80) | Some(183)),
        "unexpected error {error:?}"
    );
    assert_eq!(fs::read(&source).unwrap(), b"created");
    assert_eq!(fs::read(&destination).unwrap(), b"appeared after check");
}

#[test]
fn identity_query_matches_alias_and_distinguishes_other_files() {
    let temp = TempRoot::new("identity");
    temp.mkdir(".oabc-kept/checkpoint-9");
    let target = temp.write("Skills/A.md", b"old");
    let other = temp.write("Skills/B.md", b"other");
    let primary = check_path(&target, true)
        .expect("check primary")
        .expect("primary identity");
    let alias = check_path(&temp.path().join("skills/a.md"), true)
        .expect("check alias")
        .expect("alias identity");
    let distinct = check_path(&other, true)
        .expect("check other")
        .expect("other identity");
    assert_eq!(primary, alias);
    assert_ne!(primary, distinct);
    let reason = rejected(execute(
        temp.path(),
        swap(
            "Skills/A.md",
            "skills/a.md",
            ".oabc-kept/checkpoint-9/keep.part",
        ),
    ));
    assert_eq!(reason, "same-path");
}

#[test]
fn eight_dot_three_short_name_alias_is_rejected_when_available() {
    let temp = TempRoot::new("short-name");
    temp.mkdir(".oabc-kept/checkpoint-8");
    let target_rel = "Skills/very long skill file name.md";
    let stage_rel = "Skills/.oabc-swap-stage-short.part";
    let kept_rel = ".oabc-kept/checkpoint-8/2026-12-20T00-00-08Z-keep.part";
    let target = temp.write(target_rel, b"old");
    temp.write(stage_rel, b"new");
    let Some(short_rel) = short_relative(temp.path(), &target) else {
        println!(
            "SKIPPED eight_dot_three_short_name_alias_is_rejected_when_available: GetShortPathNameW failed"
        );
        return;
    };
    if short_rel.eq_ignore_ascii_case(target_rel) {
        println!(
            "SKIPPED eight_dot_three_short_name_alias_is_rejected_when_available: this test drive did not create a distinct 8.3 short name"
        );
        return;
    }
    let long_identity = check_path(&target, true)
        .expect("check long path")
        .expect("long identity");
    let short_identity = check_path(&temp.path().join(&short_rel), true)
        .expect("check short path")
        .expect("short identity");
    assert_eq!(long_identity, short_identity);
    let reason = rejected(execute(temp.path(), swap(target_rel, &short_rel, kept_rel)));
    if short_rel.contains('~') {
        assert_eq!(reason, "invalid-component");
    } else {
        assert_eq!(reason, "same-path");
    }
    assert_eq!(fs::read(&target).unwrap(), b"old");
    assert_eq!(fs::read(temp.path().join(stage_rel)).unwrap(), b"new");
    assert!(!temp.path().join(kept_rel).exists());
}

#[test]
fn parent_junction_is_rejected_before_win32_call() {
    let temp = TempRoot::new("junction");
    let bot = temp.mkdir("bot");
    let outside = temp.mkdir("outside");
    let target = outside.join("target.md");
    fs::write(&target, b"old").expect("write target");
    let stage = outside.join("stage.part");
    fs::write(&stage, b"new").expect("write stage");
    let kept = outside.join("kept.part");
    let link = bot.join("linked");
    create_junction(&outside, &link);

    let reason = rejected(execute(
        &bot,
        swap("linked/target.md", "linked/stage.part", "linked/kept.part"),
    ));
    assert_eq!(reason, "reparse");
    assert_eq!(fs::read(&target).unwrap(), b"old");
    assert_eq!(fs::read(&stage).unwrap(), b"new");
    assert!(!kept.exists());
    fs::remove_dir(&link).expect("remove junction");
}

#[test]
fn hard_link_target_is_rejected_before_win32_call() {
    let temp = TempRoot::new("hard-link");
    let target_rel = "memory/MEMORY.md";
    let stage_rel = "memory/.oabc-swap-stage-hard.part";
    let kept_rel = ".oabc-kept/checkpoint-6/2026-12-20T00-00-06Z-keep.part";
    temp.mkdir(".oabc-kept/checkpoint-6");
    let target = temp.write(target_rel, b"old");
    let stage = temp.write(stage_rel, b"new");
    let alias = temp.path().join("memory/MEMORY.alias.md");
    fs::hard_link(&target, &alias).expect("create hard link");

    let reason = rejected(execute(temp.path(), swap(target_rel, stage_rel, kept_rel)));
    assert_eq!(reason, "hard-link");
    assert_eq!(fs::read(&target).unwrap(), b"old");
    assert_eq!(fs::read(&alias).unwrap(), b"old");
    assert_eq!(fs::read(&stage).unwrap(), b"new");
    assert!(!temp.path().join(kept_rel).exists());
}

#[test]
fn invalid_components_reserved_names_and_same_path_aliases_are_rejected() {
    let temp = TempRoot::new("names");
    temp.mkdir(".oabc-kept/checkpoint-7");
    temp.write("Skills/A.md", b"old");
    temp.write("Skills/.oabc-swap-stage-test.part", b"new");
    let kept = ".oabc-kept/checkpoint-7/2026-12-20T00-00-07Z-keep.part";

    let same_path = rejected(execute(
        temp.path(),
        swap("Skills/A.md", "skills/a.md", kept),
    ));
    assert_eq!(same_path, "same-path");
    let kept_same = rejected(execute(
        temp.path(),
        swap(
            "Skills/A.md",
            "Skills/.oabc-swap-stage-test.part",
            "skills/a.md",
        ),
    ));
    assert_eq!(kept_same, "same-path");
    let traversal = rejected(execute(
        temp.path(),
        swap("../A.md", "Skills/.oabc-swap-stage-test.part", kept),
    ));
    assert_eq!(traversal, "invalid-component");
    let reserved = rejected(execute(
        temp.path(),
        swap("Skills/CON.md", "Skills/.oabc-swap-stage-test.part", kept),
    ));
    assert_eq!(reserved, "invalid-component");
    let superscript = rejected(execute(
        temp.path(),
        swap("Skills/COM².md", "Skills/.oabc-swap-stage-test.part", kept),
    ));
    assert_eq!(superscript, "invalid-component");
    let superscript_five = rejected(execute(
        temp.path(),
        swap("Skills/COM⁵.md", "Skills/.oabc-swap-stage-test.part", kept),
    ));
    assert_eq!(superscript_five, "invalid-component");
    let tilde = rejected(execute(
        temp.path(),
        swap("Skills/A.md", "Skills/short~1.part", kept),
    ));
    assert_eq!(tilde, "invalid-component");
    let deep = format!("{}A.md", "a/".repeat(64));
    let too_deep = rejected(execute(
        temp.path(),
        swap(&deep, "Skills/.oabc-swap-stage-test.part", kept),
    ));
    assert_eq!(too_deep, "invalid-component");
    let long = format!("{}.md", "a".repeat(1023));
    let too_long = rejected(execute(
        temp.path(),
        swap(&long, "Skills/.oabc-swap-stage-test.part", kept),
    ));
    assert_eq!(too_long, "invalid-component");
    assert_eq!(fs::read(temp.path().join("Skills/A.md")).unwrap(), b"old");
    assert_eq!(
        fs::read(temp.path().join("Skills/.oabc-swap-stage-test.part")).unwrap(),
        b"new"
    );
}
