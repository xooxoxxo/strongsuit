//! Finds the `suit` CLI and runs its allowlisted commands. The app holds no
//! strongsuit rules; everything it knows comes from the JSON `suit` prints.

use std::ffi::{OsStr, OsString};
use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde_json::Value;
use tauri::Manager;

/// The only commands the frontend may run. `run`, `review` and `install` are
/// not here: they start code or approve it, which stays in a terminal.
const ALLOWED: [&str; 6] = ["library", "list", "edit", "new", "rename", "delete"];

/// Set to a `suit` binary to use it instead of any other.
const ENV_BIN: &str = "STRONGSUIT_SUIT_BIN";

/// Commands that write. An old `suit` reads `new` as its legacy edit command,
/// so these run only after [`check_compatible`].
const MUTATING: [&str; 4] = ["edit", "new", "rename", "delete"];

/// How long one `suit` call may take.
const TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug)]
pub enum SuitError {
    NotAllowed(String),
    NotFound(String),
    /// `suit` ran and said why it failed.
    Cli(String),
    /// The installed `suit` is too old for this app; holds what it said.
    Outdated(String),
    Failed(String),
}

impl std::fmt::Display for SuitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SuitError::NotAllowed(what) => write!(f, "the app does not run {what}"),
            SuitError::NotFound(at) => write!(
                f,
                "suit was not found{at}. Install strongsuit, or set \"suit\" to its path in the app's settings.json"
            ),
            SuitError::Cli(message) | SuitError::Failed(message) => f.write_str(message),
            SuitError::Outdated(said) => write!(
                f,
                "this suit is too old for the app; update strongsuit (suit said: {said})"
            ),
        }
    }
}

/// Where `suit` and the `node` it needs are usually installed. An app started
/// from Finder gets a minimal PATH that has none of these.
pub fn search_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
    ];
    let Some(home) = home else { return dirs };
    for rel in [".local/bin", ".npm-global/bin", ".volta/bin"] {
        dirs.push(home.join(rel));
    }
    // nvm keeps one bin dir per node version: newest first.
    let version = |dir: &PathBuf| -> Vec<u64> {
        let name = dir.file_name().and_then(OsStr::to_str).unwrap_or_default();
        name.trim_start_matches('v')
            .split('.')
            .map(|n| n.parse().unwrap_or(0))
            .collect()
    };
    let mut nvm: Vec<PathBuf> = std::fs::read_dir(home.join(".nvm/versions/node"))
        .map(|entries| entries.flatten().map(|e| e.path()).collect())
        .unwrap_or_default();
    nvm.sort_by_key(|dir| std::cmp::Reverse(version(dir)));
    dirs.extend(nvm.into_iter().map(|dir| dir.join("bin")));
    dirs
}

fn is_executable(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// The first of: `env_bin`, `setting`, `suit` on `path`, `suit` in `dirs`.
/// A binary chosen by `env_bin` or `setting` is never replaced by another.
pub fn find_suit_in(
    env_bin: Option<&OsStr>,
    setting: Option<&Path>,
    path: Option<&OsStr>,
    dirs: &[PathBuf],
) -> Result<PathBuf, SuitError> {
    let env_bin = env_bin.filter(|v| !v.is_empty()).map(Path::new);
    if let Some(chosen) = env_bin.or(setting) {
        if !chosen.is_absolute() {
            return Err(SuitError::Failed(format!(
                "the path to suit must be absolute, not '{}'",
                chosen.display()
            )));
        }
        return if is_executable(chosen) {
            Ok(chosen.to_path_buf())
        } else {
            Err(SuitError::NotFound(format!(" at {}", chosen.display())))
        };
    }
    path.map(|p| std::env::split_paths(p).collect::<Vec<_>>())
        .unwrap_or_default()
        .iter()
        .chain(dirs)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join("suit"))
        .find(|bin| is_executable(bin))
        .ok_or_else(|| SuitError::NotFound(String::new()))
}

/// [`find_suit_in`] with this process's environment.
pub fn find_suit(setting: Option<&Path>) -> Result<PathBuf, SuitError> {
    find_suit_in(
        std::env::var_os(ENV_BIN).as_deref(),
        setting,
        std::env::var_os("PATH").as_deref(),
        &search_dirs(home().as_deref()),
    )
}

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

/// `{"suit":"/path"}` in `<config_dir>/settings.json`. No file, or no `suit`
/// key, is no setting; a file that cannot be read as that is an error.
pub fn setting_from(config_dir: &Path) -> Result<Option<PathBuf>, SuitError> {
    let file = config_dir.join("settings.json");
    let broken = |why: String| SuitError::Failed(format!("{}: {why}", file.display()));
    let text = match std::fs::read_to_string(&file) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(broken(e.to_string())),
    };
    let settings: serde_json::Map<String, Value> =
        serde_json::from_str(&text).map_err(|e| broken(e.to_string()))?;
    match settings.get("suit") {
        None => Ok(None),
        Some(Value::String(suit)) => Ok(Some(PathBuf::from(suit))),
        Some(_) => Err(broken("\"suit\" must be a string".to_string())),
    }
}

/// `suit` is a `#!/usr/bin/env node` script, so its PATH must reach `node`:
/// first beside the binary, then our own PATH, then the known dirs.
fn child_path(bin: &Path) -> OsString {
    let own = std::env::var_os("PATH").unwrap_or_default();
    let mut dirs: Vec<PathBuf> = Vec::new();
    for dir in bin
        .parent()
        .map(Path::to_path_buf)
        .into_iter()
        .chain(std::env::split_paths(&own))
        .chain(search_dirs(home().as_deref()))
    {
        // A dir with ':' in its name cannot be written in a PATH.
        if dir.is_absolute()
            && !dir.as_os_str().to_string_lossy().contains(':')
            && !dirs.contains(&dir)
        {
            dirs.push(dir);
        }
    }
    std::env::join_paths(dirs).unwrap_or(own)
}

/// What one finished `suit` process left.
struct Finished {
    status: ExitStatus,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

/// Reads a pipe to its end on a thread of its own, so the child never blocks on
/// a full one.
fn drain(pipe: Option<impl Read + Send + 'static>) -> mpsc::Receiver<Vec<u8>> {
    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        if let Some(mut pipe) = pipe {
            // What was read before an error is still worth showing.
            let _ = pipe.read_to_end(&mut bytes);
        }
        let _ = send.send(bytes);
    });
    receive
}

/// Runs `bin args... --json` without a shell, and kills it after `timeout`.
fn execute(bin: &Path, args: &[String], timeout: Duration) -> Result<Finished, SuitError> {
    let failed = |e: std::io::Error| {
        if bin.exists() {
            SuitError::Failed(format!("could not run {}: {e}", bin.display()))
        } else {
            SuitError::NotFound(format!(" at {}", bin.display()))
        }
    };
    let mut child = Command::new(bin)
        .args(args)
        .arg("--json")
        .env("PATH", child_path(bin))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(failed)?;
    let stdout = drain(child.stdout.take());
    let stderr = drain(child.stderr.take());

    let deadline = Instant::now() + timeout;
    let left = || deadline.saturating_duration_since(Instant::now());
    // A process that `suit` started can hold a pipe open after `suit` is gone,
    // so the reads have the same deadline, and are not joined.
    let finished = loop {
        if let Some(status) = child.try_wait().map_err(failed)? {
            break stdout.recv_timeout(left()).ok().and_then(|stdout| {
                let stderr = stderr.recv_timeout(left()).ok()?;
                Some(Finished {
                    status,
                    stdout,
                    stderr,
                })
            });
        }
        if left().is_zero() {
            break None;
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    finished.ok_or_else(|| {
        // Both fail only when the child has already exited.
        let _ = child.kill();
        let _ = child.wait();
        SuitError::Failed(format!(
            "suit {} did not answer within {} seconds and was stopped",
            args[0],
            timeout.as_secs_f32()
        ))
    })
}

/// The start of what `suit` printed, for an error message.
fn snippet(text: &str) -> String {
    text.trim().chars().take(200).collect()
}

/// The one JSON value `suit` printed, or why there is none.
fn call(bin: &Path, args: &[String], timeout: Duration) -> Result<Value, SuitError> {
    let command = &args[0];
    let output = execute(bin, args, timeout)?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let failed = || {
        SuitError::Failed(format!(
            "suit {command} failed ({}): {stderr}",
            output.status
        ))
    };

    let Ok(value) = serde_json::from_str::<Value>(&stdout) else {
        // An old suit prints its listing for people (exit 0) or its help on
        // stdout; anything else, such as a crash, is shown as it is.
        let old = output.status.success()
            || stdout.contains("$ suit ")
            || stderr.contains("unknown command");
        return Err(if !old {
            failed()
        } else if stderr.is_empty() {
            SuitError::Outdated(snippet(&stdout))
        } else {
            SuitError::Outdated(stderr)
        });
    };
    if value["state"] == "error" {
        let message = value["message"].as_str().unwrap_or(&stderr);
        return Err(SuitError::Cli(message.to_string()));
    }
    if !output.status.success() {
        return Err(failed());
    }
    Ok(value)
}

/// `library --json` changes nothing and only a `suit` new enough for this app
/// answers it.
fn check_compatible(bin: &Path, timeout: Duration) -> Result<(), SuitError> {
    let library = call(bin, &["library".to_string()], timeout)?;
    if library["items"].is_array() {
        Ok(())
    } else {
        Err(SuitError::Outdated(snippet(&library.to_string())))
    }
}

/// Runs an allowlisted command and returns the one JSON value it prints.
pub fn run_suit(bin: &Path, args: &[String]) -> Result<Value, SuitError> {
    run_suit_within(bin, args, TIMEOUT)
}

/// [`run_suit`] with its own limit for each `suit` process.
pub fn run_suit_within(bin: &Path, args: &[String], timeout: Duration) -> Result<Value, SuitError> {
    let command = args.first().map(String::as_str).unwrap_or_default();
    if !ALLOWED.contains(&command) {
        return Err(SuitError::NotAllowed(format!("'suit {command}'")));
    }
    // After `--`, suit would not read the `--json` added to the arguments.
    if args.iter().any(|a| a == "--") {
        return Err(SuitError::NotAllowed("a '--' argument".to_string()));
    }
    if MUTATING.contains(&command) {
        check_compatible(bin, timeout)?;
    }
    call(bin, args, timeout)
}

#[tauri::command]
pub async fn suit(app: tauri::AppHandle, args: Vec<String>) -> Result<Value, String> {
    let config_dir = app.path().app_config_dir().ok();
    // The child process blocks: keep it off the async runtime's threads.
    tauri::async_runtime::spawn_blocking(move || {
        let setting = match config_dir.as_deref() {
            Some(dir) => setting_from(dir)?,
            None => None,
        };
        run_suit(&find_suit(setting.as_deref())?, &args)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e: SuitError| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::time::Duration;

    fn fake() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fake-suit.sh")
    }

    fn run(args: &[&str]) -> Result<serde_json::Value, SuitError> {
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        run_suit(&fake(), &args)
    }

    /// A fresh directory under the system temp dir, removed on drop.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(name: &str) -> TempDir {
            let dir = std::env::temp_dir().join(format!("suit-test-{}-{name}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }

        fn file(&self, rel: &str, mode: u32) -> PathBuf {
            let p = self.0.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(&p, "#!/bin/sh\n").unwrap();
            fs::set_permissions(&p, fs::Permissions::from_mode(mode)).unwrap();
            p
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn refuses_commands_outside_the_allowlist() {
        for args in [&["run"][..], &["install"], &[]] {
            assert!(
                matches!(run(args), Err(SuitError::NotAllowed(_))),
                "{args:?}"
            );
        }
    }

    #[test]
    fn refuses_a_double_dash_argument() {
        assert!(matches!(
            run(&["list", "--"]),
            Err(SuitError::NotAllowed(_))
        ));
    }

    #[test]
    fn parses_json_from_the_fake_binary() {
        assert_eq!(run(&["list"]).unwrap()["suits"][0]["name"], "coding");
    }

    #[test]
    fn appends_json_flag() {
        assert_eq!(
            run(&["rename", "a", "b"]).unwrap()["args"],
            "rename a b --json"
        );
    }

    #[test]
    fn maps_cli_error_json() {
        match run(&["delete", "missing"]) {
            Err(SuitError::Cli(m)) => assert_eq!(m, "no suit named 'missing'"),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn other_failures_carry_stderr() {
        let message = run(&["edit", "x"]).unwrap_err().to_string();
        assert!(message.contains("node: No such file"), "{message}");
        assert!(!message.contains("update strongsuit"), "{message}");
    }

    #[test]
    fn missing_binary_is_a_clear_error() {
        let gone = Path::new("/nonexistent/suit");
        let run_err = run_suit(gone, &["list".to_string()])
            .unwrap_err()
            .to_string();
        assert!(run_err.contains("suit was not found"), "{run_err}");
        let find_err = find_suit_in(None, None, None, &[]).unwrap_err().to_string();
        assert!(find_err.contains("suit was not found"), "{find_err}");
    }

    #[test]
    fn child_path_holds_the_binary_dir_and_the_search_dirs() {
        let path = run(&["list", "--show-path"]).unwrap()["path"]
            .as_str()
            .unwrap()
            .to_string();
        let dirs: Vec<PathBuf> = std::env::split_paths(&path).collect();
        assert_eq!(dirs[0], fake().parent().unwrap());
        assert!(dirs.contains(&PathBuf::from("/opt/homebrew/bin")), "{path}");
    }

    #[test]
    fn lookup_order_is_env_setting_path_then_known_dirs() {
        let t = TempDir::new("order");
        let env = t.file("env/suit", 0o755);
        let setting = t.file("setting/suit", 0o755);
        let on_path = t.file("path/suit", 0o755);
        let known = t.file("known/suit", 0o755);
        let path = on_path.parent().unwrap().as_os_str();
        let dirs = [known.parent().unwrap().to_path_buf()];
        let find = |e: Option<&Path>, s: Option<&Path>, p: Option<&OsStr>| {
            find_suit_in(e.map(Path::as_os_str), s, p, &dirs).unwrap()
        };
        assert_eq!(find(Some(&env), Some(&setting), Some(path)), env);
        assert_eq!(find(None, Some(&setting), Some(path)), setting);
        assert_eq!(find(None, None, Some(path)), on_path);
        assert_eq!(find(None, None, None), known);
    }

    #[test]
    fn a_chosen_binary_that_is_not_there_is_not_replaced() {
        let t = TempDir::new("chosen");
        let known = t.file("known/suit", 0o755);
        let dirs = [known.parent().unwrap().to_path_buf()];
        let gone = t.0.join("gone/suit");
        let err = find_suit_in(None, Some(&gone), None, &dirs)
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("suit was not found") && err.contains("gone/suit"),
            "{err}"
        );
    }

    #[test]
    fn a_file_that_cannot_be_executed_is_skipped() {
        let t = TempDir::new("mode");
        let plain = t.file("plain/suit", 0o644);
        let good = t.file("good/suit", 0o755);
        let dirs = [
            plain.parent().unwrap().to_path_buf(),
            good.parent().unwrap().to_path_buf(),
        ];
        assert_eq!(find_suit_in(None, None, None, &dirs).unwrap(), good);
    }

    #[test]
    fn search_dirs_include_every_nvm_node_newest_first() {
        let t = TempDir::new("nvm");
        for v in ["v9.0.0", "v24.1.0", "v22.3.0"] {
            t.file(&format!(".nvm/versions/node/{v}/bin/node"), 0o755);
        }
        let dirs = search_dirs(Some(&t.0));
        let nvm: Vec<&PathBuf> = dirs
            .iter()
            .filter(|d| d.starts_with(t.0.join(".nvm")))
            .collect();
        let expected: Vec<PathBuf> = ["v24.1.0", "v22.3.0", "v9.0.0"]
            .iter()
            .map(|v| t.0.join(format!(".nvm/versions/node/{v}/bin")))
            .collect();
        assert_eq!(nvm, expected.iter().collect::<Vec<_>>());
        assert!(dirs.contains(&t.0.join(".volta/bin")));
    }

    #[test]
    fn setting_is_read_from_settings_json() {
        let t = TempDir::new("settings");
        assert_eq!(setting_from(&t.0).unwrap(), None);
        fs::write(t.0.join("settings.json"), r#"{"other":1}"#).unwrap();
        assert_eq!(setting_from(&t.0).unwrap(), None);
        fs::write(t.0.join("settings.json"), r#"{"suit":"/x/suit"}"#).unwrap();
        assert_eq!(setting_from(&t.0).unwrap(), Some(PathBuf::from("/x/suit")));
    }

    #[test]
    fn a_broken_settings_file_is_an_error() {
        let t = TempDir::new("broken-settings");
        for text in ["{suit:", "[]", r#"{"suit":5}"#, r#"{"suit":null}"#] {
            fs::write(t.0.join("settings.json"), text).unwrap();
            let message = setting_from(&t.0).unwrap_err().to_string();
            assert!(message.contains("settings.json"), "{text}: {message}");
        }
    }

    #[test]
    fn a_chosen_path_must_be_absolute() {
        // Relative to the test's working directory, this exists and runs.
        let relative = Path::new("tests/fake-suit.sh");
        for (env, setting) in [
            (Some(relative.as_os_str()), None),
            (None, Some(relative)),
            (None, Some(Path::new(""))),
        ] {
            let message = find_suit_in(env, setting, None, &[])
                .unwrap_err()
                .to_string();
            assert!(message.contains("absolute"), "{message}");
        }
    }

    /// A symlink to a fake in `tests/`, so that the fake logs its calls.
    struct Logged {
        bin: PathBuf,
        _dir: TempDir,
    }

    impl Logged {
        fn new(script: &str, name: &str) -> Logged {
            let dir = TempDir::new(name);
            let bin = dir.0.join("suit");
            let target = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("tests")
                .join(script);
            std::os::unix::fs::symlink(target, &bin).unwrap();
            Logged { bin, _dir: dir }
        }

        fn run(&self, args: &[&str]) -> Result<Value, SuitError> {
            let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
            run_suit(&self.bin, &args)
        }

        fn calls(&self) -> Vec<String> {
            fs::read_to_string(self.bin.with_extension("log"))
                .unwrap_or_default()
                .lines()
                .map(str::to_string)
                .collect()
        }
    }

    #[test]
    fn an_old_suit_is_reported_for_reading_commands() {
        let old = Logged::new("fake-old-suit.sh", "old-read");
        for (command, said) in [("list", "Skill library"), ("library", "Usage")] {
            let message = old.run(&[command]).unwrap_err().to_string();
            assert!(message.contains("update strongsuit"), "{message}");
            assert!(message.contains(said), "{message}");
        }
    }

    #[test]
    fn an_old_suit_is_never_asked_to_change_anything() {
        let old = Logged::new("fake-old-suit.sh", "old-write");
        for args in [
            &["new", "x"][..],
            &["edit", "x"],
            &["rename", "a", "b"],
            &["delete", "x"],
        ] {
            let err = old.run(args).unwrap_err();
            assert!(matches!(err, SuitError::Outdated(_)), "{args:?}: {err:?}");
        }
        assert_eq!(old.calls(), vec!["library --json"; 4]);
    }

    #[test]
    fn a_current_suit_is_checked_before_a_change() {
        let current = Logged::new("fake-suit.sh", "current-write");
        current.run(&["new", "x"]).unwrap();
        current.run(&["list"]).unwrap();
        assert_eq!(
            current.calls(),
            ["library --json", "new x --json", "list --json"]
        );
    }

    #[test]
    fn a_crash_is_not_blamed_on_an_old_suit() {
        let broken = Logged::new("fake-broken-suit.sh", "broken");
        for args in [&["library"][..], &["new", "x"]] {
            let message = broken.run(args).unwrap_err().to_string();
            assert!(message.contains("node: No such file"), "{message}");
            assert!(!message.contains("update strongsuit"), "{message}");
        }
        assert_eq!(broken.calls(), vec!["library --json"; 2]);
    }

    #[test]
    fn a_hung_suit_is_killed() {
        let started = std::time::Instant::now();
        let args = ["list".to_string(), "--hang".to_string()];
        let message = run_suit_within(&fake(), &args, Duration::from_millis(300))
            .unwrap_err()
            .to_string();
        assert!(message.contains("did not answer"), "{message}");
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn output_larger_than_a_pipe_does_not_deadlock() {
        let args = ["list".to_string(), "--big".to_string()];
        let value = run_suit_within(&fake(), &args, Duration::from_secs(20)).unwrap();
        assert_eq!(value["big"].as_str().unwrap().len(), 300000);
    }
}
