//! Finds the `suit` CLI and runs its allowlisted commands. The app holds no
//! strongsuit rules; everything it knows comes from the JSON `suit` prints.

use std::ffi::{OsStr, OsString};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::{mpsc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use serde_json::Value;
use tauri::Manager;

/// Set to a `suit` binary to use it instead of any other.
const ENV_BIN: &str = "STRONGSUIT_SUIT_BIN";

/// How long one `suit` call may take.
const TIMEOUT: Duration = Duration::from_secs(60);

/// How long a review may take: it may fetch packages.
const REVIEW_TIMEOUT: Duration = Duration::from_secs(600);

/// Between SIGTERM and SIGKILL.
pub const GRACE: Duration = Duration::from_secs(2);

/// The most the frontend may pipe to `suit`.
const MAX_INPUT: usize = 1024 * 1024;

/// What one allowed command is.
pub struct Shape {
    /// Runs through `start_job`; every other command runs through `suit`.
    pub job: bool,
    /// Reads stdin, which is then required.
    input: bool,
    /// Writes. An old `suit` reads `new` as its legacy edit command, so these
    /// run only after [`check_compatible`].
    mutating: bool,
    /// Its `changed` and `refused` documents are answers, not errors.
    answer: bool,
    pub limit: Option<Duration>,
}

/// The commands the frontend may run, by their whole shape: anything more or
/// less than these words is refused. `run`, `install` and a review that asks or
/// approves on its own are not here: they stay in a terminal.
pub fn classify(args: &[String]) -> Result<Shape, SuitError> {
    // A value that starts with '-' would be read as a flag.
    let value = |v: &str| !v.is_empty() && !v.starts_with('-');
    let item = |r: &str| {
        r.split_once(':').is_some_and(|(kind, name)| {
            ["skills", "commands", "agents", "rules", "mcp"].contains(&kind) && !name.is_empty()
        })
    };
    let read = Shape {
        job: false,
        input: false,
        mutating: false,
        answer: false,
        limit: Some(TIMEOUT),
    };
    let write = Shape {
        mutating: true,
        ..read
    };
    let text = Shape {
        input: true,
        ..write
    };
    let words: Vec<&str> = args.iter().map(String::as_str).collect();
    Ok(match words.as_slice() {
        ["library"] | ["list"] | ["usage"] | ["sessions"] => read,
        ["sessions", "--suit", s] if value(s) => read,
        ["info", r] if item(r) => read,
        ["new" | "delete", s] if value(s) => write,
        ["rename", a, b] if value(a) && value(b) => write,
        ["library", "remove", r] if item(r) => write,
        ["edit", s, "--add" | "--remove", r] if value(s) && item(r) => write,
        ["edit", s, "--add", r, "--from" | "--copy", v] if value(s) && item(r) && value(v) => write,
        ["note", r] if item(r) => text,
        ["describe", s] if value(s) => text,
        ["review", s, "--answer"] if value(s) => Shape {
            answer: true,
            limit: Some(REVIEW_TIMEOUT),
            ..text
        },
        ["review", s, "--plan"] if value(s) => Shape {
            job: true,
            limit: Some(REVIEW_TIMEOUT),
            ..read
        },
        ["usage", "--refresh"] => Shape {
            job: true,
            limit: None,
            ..read
        },
        _ => return Err(SuitError::NotAllowed(format!("'suit {}'", words.join(" ")))),
    })
}

#[derive(Debug)]
pub enum SuitError {
    NotAllowed(String),
    NotFound(String),
    /// `suit` ran and said why it failed.
    Cli(String),
    /// The installed `suit` is too old for this app; holds what it said.
    Outdated(String),
    Failed(String),
    /// The user, or quitting, stopped it.
    Cancelled,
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
            SuitError::Cancelled => f.write_str("cancelled"),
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

/// Lets another thread stop a run. The run's process group is in `pgid` while
/// there is one.
#[derive(Default)]
pub struct Control(Mutex<State>);

#[derive(Default)]
pub struct State {
    pub cancelled: bool,
    pub pgid: Option<u32>,
}

impl Control {
    pub fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Signals a whole process group: `suit` and what it started. A group that is
/// already gone is not an error.
pub fn signal_group(pgid: u32, signal: &str) {
    let _ = Command::new("/bin/kill")
        .args(["-s", signal, "--", &format!("-{pgid}")])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

/// `progress <read> <total>`, as `suit usage --refresh` prints it.
fn progress_line(line: &[u8]) -> Option<(u64, u64)> {
    let mut words = std::str::from_utf8(line).ok()?.split_whitespace();
    if words.next()? != "progress" {
        return None;
    }
    let read = words.next()?.parse().ok()?;
    let total = words.next()?.parse().ok()?;
    words.next().is_none().then_some((read, total))
}

/// [`drain`] for stderr: progress lines are sent as they come, and are not part
/// of what is kept.
fn drain_lines(
    pipe: Option<impl Read + Send + 'static>,
    progress: mpsc::Sender<(u64, u64)>,
) -> mpsc::Receiver<Vec<u8>> {
    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || {
        let mut kept = Vec::new();
        if let Some(pipe) = pipe {
            let mut pipe = BufReader::new(pipe);
            let mut line = Vec::new();
            while pipe.read_until(b'\n', &mut line).is_ok_and(|n| n > 0) {
                match progress_line(&line) {
                    Some(at) => drop(progress.send(at)),
                    None => kept.extend_from_slice(&line),
                }
                line.clear();
            }
            // What was read before an error is still worth showing.
            kept.extend_from_slice(&line);
        }
        let _ = send.send(kept);
    });
    receive
}

/// Runs `bin args... --json` without a shell, in a process group of its own.
/// Past `limit`, or once `control` is cancelled, the group gets SIGTERM and
/// after [`GRACE`] SIGKILL.
fn execute(
    bin: &Path,
    args: &[String],
    input: Option<&str>,
    limit: Option<Duration>,
    control: &Control,
    on_progress: &mut dyn FnMut(u64, u64),
) -> Result<Finished, SuitError> {
    let failed = |e: std::io::Error| {
        if bin.exists() {
            SuitError::Failed(format!("could not run {}: {e}", bin.display()))
        } else {
            SuitError::NotFound(format!(" at {}", bin.display()))
        }
    };
    let mut child = {
        // Held over the spawn, so a cancel never misses the new group.
        let mut state = control.state();
        if state.cancelled {
            return Err(SuitError::Cancelled);
        }
        let child = Command::new(bin)
            .args(args)
            .arg("--json")
            .env("PATH", child_path(bin))
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0)
            .spawn()
            .map_err(failed)?;
        state.pgid = Some(child.id());
        child
    };
    let pgid = child.id();
    if let (Some(mut pipe), Some(input)) = (child.stdin.take(), input) {
        let input = input.as_bytes().to_vec();
        // On a thread: `suit` may not read it all, or at all. Dropping the
        // pipe ends its input.
        std::thread::spawn(move || drop(pipe.write_all(&input)));
    }
    let (progress_send, progress) = mpsc::channel();
    let stdout = drain(child.stdout.take());
    let stderr = drain_lines(child.stderr.take(), progress_send);

    let mut deadline = limit.map(|limit| Instant::now() + limit);
    let (mut status, mut out, mut err) = (None, None, None);
    // A process that `suit` started can hold a pipe open after `suit` is gone,
    // so the reads have the same deadline, and are not joined.
    let stopped = loop {
        if control.state().cancelled {
            break SuitError::Cancelled;
        }
        if status.is_none() {
            status = child.try_wait().map_err(failed)?;
            // With no limit, the pipes still get one once `suit` has exited.
            if status.is_some() && deadline.is_none() {
                deadline = Some(Instant::now() + GRACE);
            }
        }
        out = out.or_else(|| stdout.try_recv().ok());
        err = err.or_else(|| stderr.try_recv().ok());
        // After `err`: every progress line was sent before it.
        for (read, total) in progress.try_iter() {
            on_progress(read, total);
        }
        if let (Some(status), Some(_), Some(_)) = (status, &out, &err) {
            control.state().pgid = None;
            return Ok(Finished {
                status,
                stdout: out.unwrap_or_default(),
                stderr: err.unwrap_or_default(),
            });
        }
        if deadline.is_some_and(|at| Instant::now() >= at) {
            break SuitError::Failed(format!(
                "suit {} did not answer within {} seconds and was stopped",
                args[0],
                limit.unwrap_or(GRACE).as_secs_f32()
            ));
        }
        // A job with no limit can run for minutes: it is looked at less often.
        std::thread::sleep(Duration::from_millis(if limit.is_none() { 50 } else { 10 }));
    };

    signal_group(pgid, "TERM");
    // `try_wait` may have reaped `suit` already. Its group id is not handed out
    // again while a member of the group is alive, which is when a signal has
    // anyone to reach.
    let kill_at = Instant::now() + GRACE;
    while (out.is_none() || err.is_none()) && Instant::now() < kill_at {
        out = out.or_else(|| stdout.try_recv().ok());
        err = err.or_else(|| stderr.try_recv().ok());
        std::thread::sleep(Duration::from_millis(10));
    }
    signal_group(pgid, "KILL");
    control.state().pgid = None;
    // Fails only when the child has already been waited for.
    let _ = child.wait();
    Err(stopped)
}

/// The start of what `suit` printed, for an error message.
fn snippet(text: &str) -> String {
    text.trim().chars().take(200).collect()
}

/// The one JSON value `suit` printed, or why there is none. With `answer`,
/// `changed` and `refused` are returned whatever the exit code.
fn read_json(command: &str, output: Finished, answer: bool) -> Result<Value, SuitError> {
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
    let answered = answer && (value["state"] == "changed" || value["state"] == "refused");
    if !output.status.success() && !answered {
        return Err(failed());
    }
    Ok(value)
}

fn call(
    bin: &Path,
    args: &[String],
    input: Option<&str>,
    timeout: Duration,
    answer: bool,
) -> Result<Value, SuitError> {
    let control = Control::default();
    let output = execute(bin, args, input, Some(timeout), &control, &mut |_, _| {})?;
    read_json(&args[0], output, answer)
}

/// `library --json` changes nothing and only a `suit` new enough for this app
/// answers it.
fn check_compatible(bin: &Path, control: &Control) -> Result<(), SuitError> {
    let args = ["library".to_string()];
    let output = execute(bin, &args, None, Some(TIMEOUT), control, &mut |_, _| {})?;
    let library = read_json(&args[0], output, false)?;
    if library["items"].is_array() {
        Ok(())
    } else {
        Err(SuitError::Outdated(snippet(&library.to_string())))
    }
}

/// Runs an allowlisted command that is not a job, with `input` on its stdin,
/// and returns the one JSON value it prints.
pub fn run_suit(bin: &Path, args: &[String], input: Option<&str>) -> Result<Value, SuitError> {
    let shape = classify(args)?;
    let command = &args[0];
    if shape.job {
        return Err(SuitError::NotAllowed(format!(
            "'suit {}' outside a job",
            args.join(" ")
        )));
    }
    match input {
        None if shape.input => {
            return Err(SuitError::NotAllowed(format!(
                "'suit {command}' without input"
            )))
        }
        Some(_) if !shape.input => {
            return Err(SuitError::NotAllowed(format!(
                "'suit {command}' with input"
            )))
        }
        Some(input) if input.len() > MAX_INPUT => {
            return Err(SuitError::Failed("the input is over 1 MiB".to_string()))
        }
        _ => {}
    }
    if shape.mutating {
        check_compatible(bin, &Control::default())?;
    }
    call(
        bin,
        args,
        input,
        shape.limit.unwrap_or(TIMEOUT),
        shape.answer,
    )
}

/// Runs a job's command: [`classify`] has already said it is one.
pub fn run_job(
    bin: &Path,
    args: &[String],
    limit: Option<Duration>,
    control: &Control,
    on_progress: &mut dyn FnMut(u64, u64),
) -> Result<Value, SuitError> {
    check_compatible(bin, control)?;
    let output = execute(bin, args, None, limit, control, on_progress)?;
    read_json(&args[0], output, false)
}

/// The `suit` chosen by the settings in `config_dir`, or else found.
pub fn resolve(config_dir: Option<&Path>) -> Result<PathBuf, SuitError> {
    let setting = match config_dir {
        Some(dir) => setting_from(dir)?,
        None => None,
    };
    find_suit(setting.as_deref())
}

#[tauri::command]
pub async fn suit(
    app: tauri::AppHandle,
    args: Vec<String>,
    input: Option<String>,
) -> Result<Value, String> {
    let config_dir = app.path().app_config_dir().ok();
    // The child process blocks: keep it off the async runtime's threads.
    tauri::async_runtime::spawn_blocking(move || {
        run_suit(&resolve(config_dir.as_deref())?, &args, input.as_deref())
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

    fn words(args: &[&str]) -> Vec<String> {
        args.iter().map(|a| a.to_string()).collect()
    }

    fn run(args: &[&str]) -> Result<serde_json::Value, SuitError> {
        run_suit(&fake(), &words(args), None)
    }

    /// Past the allowlist: for what the fake only does when asked by a flag.
    fn raw(args: &[&str], timeout: Duration) -> Result<Value, SuitError> {
        call(&fake(), &words(args), None, timeout, false)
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
    fn allows_every_shape_the_app_uses() {
        for args in [
            "library",
            "list",
            "edit s --add skills:a",
            "edit s --remove mcp:a",
            "edit s --add mcp:a --from other",
            "edit s --add mcp:a --copy a-from-s",
            "new s",
            "rename a b",
            "delete s",
            "library remove commands:a",
            "info agents:a",
            "note rules:a",
            "describe s",
            "sessions",
            "sessions --suit s",
            "usage",
            "usage --refresh",
            "review s --plan",
            "review s --answer",
        ] {
            let args: Vec<&str> = args.split(' ').collect();
            assert!(classify(&words(&args)).is_ok(), "{args:?}");
        }
    }

    #[test]
    fn refuses_every_other_shape() {
        for args in [
            "",
            "run s",
            "install x",
            "review",
            "review s",
            "review --plan",
            "review s --yes",
            "review s --update",
            "review s --plan --yes",
            "review s --answer --yes",
            "review s --plan --allow-young-deps",
            "review s --allow-young-deps",
            "usage --refresh --x",
            "usage x",
            "library x",
            "library remove",
            "library remove skills:a skills:b",
            "list --project",
            "info a",
            "info hooks:a",
            "info skills:",
            "note skills:a x",
            "describe s x",
            "describe -s",
            "new --skills",
            "new s --skills a",
            "rename a -b",
            "delete s --yes",
            "delete -h",
            "sessions --suit",
            "sessions --suit -x",
            "sessions s",
            "edit s",
            "edit s --add -x",
            "edit s --add a",
            "edit s --add skills:a --add skills:b",
            "edit s --add skills:a --yes",
            "edit s --remove mcp:a --from x",
            "edit s --remove mcp:a --copy x",
            "edit s --add mcp:a --from -x",
            "edit s --add mcp:a --from x --copy y",
            "edit s --from x --add mcp:a",
            "--version",
        ] {
            let args: Vec<&str> = args.split(' ').filter(|a| !a.is_empty()).collect();
            assert!(
                matches!(run(&args), Err(SuitError::NotAllowed(_))),
                "{args:?}"
            );
        }
        assert!(matches!(
            run(&["delete", ""]),
            Err(SuitError::NotAllowed(_))
        ));
    }

    #[test]
    fn jobs_and_calls_do_not_cross() {
        for args in [&["usage", "--refresh"][..], &["review", "s", "--plan"]] {
            assert!(
                matches!(run(args), Err(SuitError::NotAllowed(_))),
                "{args:?}"
            );
        }
    }

    #[test]
    fn input_reaches_stdin_of_the_commands_that_take_it() {
        for args in [
            &["note", "skills:a"][..],
            &["describe", "s"],
            &["review", "s", "--answer"],
        ] {
            let value = run_suit(&fake(), &words(args), Some("two\nlines")).unwrap();
            assert_eq!(value["stdin"], "two lines", "{args:?}");
        }
        // Empty is how a note is removed.
        let value = run_suit(&fake(), &words(&["describe", "s"]), Some("")).unwrap();
        assert_eq!(value["stdin"], "");
    }

    #[test]
    fn input_is_required_there_and_refused_elsewhere() {
        for args in [
            &["note", "skills:a"][..],
            &["describe", "s"],
            &["review", "s", "--answer"],
        ] {
            let err = run_suit(&fake(), &words(args), None).unwrap_err();
            assert!(matches!(err, SuitError::NotAllowed(_)), "{args:?}: {err:?}");
        }
        let err = run_suit(&fake(), &words(&["list"]), Some("x")).unwrap_err();
        assert!(matches!(err, SuitError::NotAllowed(_)), "{err:?}");
    }

    #[test]
    fn input_over_the_cap_is_refused_before_anything_runs() {
        let current = Logged::new("fake-suit.sh", "cap");
        let big = "a".repeat(1024 * 1024 + 1);
        let err = run_suit(&current.bin, &words(&["describe", "s"]), Some(&big)).unwrap_err();
        assert!(err.to_string().contains("1 MiB"), "{err}");
        assert!(current.calls().is_empty());
    }

    #[test]
    fn input_larger_than_a_pipe_does_not_block_a_command_that_ignores_it() {
        let big = "a".repeat(1024 * 1024);
        let args = words(&["note", "skills:ignores"]);
        let value = run_suit(&fake(), &args, Some(&big)).unwrap();
        assert_eq!(value["state"], "ok");
    }

    #[test]
    fn changed_and_refused_answers_are_values() {
        for (suit, state) in [("changed", "changed"), ("refused", "refused")] {
            let args = words(&["review", suit, "--answer"]);
            let value = run_suit(&fake(), &args, Some("{}")).unwrap();
            assert_eq!(value["state"], state);
        }
        let args = words(&["review", "broken", "--answer"]);
        let err = run_suit(&fake(), &args, Some("{}")).unwrap_err();
        assert!(matches!(err, SuitError::Cli(_)), "{err:?}");
    }

    #[test]
    fn the_session_id_is_passed_through() {
        std::env::set_var("STRONGSUIT_SESSION_ID", "abc");
        let value = raw(&["list", "--session"], Duration::from_secs(20)).unwrap();
        assert_eq!(value["session"], "abc");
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
        let message = run(&["edit", "x", "--add", "skills:a"])
            .unwrap_err()
            .to_string();
        assert!(message.contains("node: No such file"), "{message}");
        assert!(!message.contains("update strongsuit"), "{message}");
    }

    #[test]
    fn missing_binary_is_a_clear_error() {
        let gone = Path::new("/nonexistent/suit");
        let run_err = run_suit(gone, &words(&["list"]), None)
            .unwrap_err()
            .to_string();
        assert!(run_err.contains("suit was not found"), "{run_err}");
        let find_err = find_suit_in(None, None, None, &[]).unwrap_err().to_string();
        assert!(find_err.contains("suit was not found"), "{find_err}");
    }

    #[test]
    fn child_path_holds_the_binary_dir_and_the_search_dirs() {
        let path = raw(&["list", "--show-path"], Duration::from_secs(20)).unwrap()["path"]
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
            let takes_input = ["note", "describe"].contains(&args[0]) || args.contains(&"--answer");
            run_suit(&self.bin, &words(args), takes_input.then_some(""))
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
            &["edit", "x", "--add", "skills:a"],
            &["rename", "a", "b"],
            &["delete", "x"],
            &["library", "remove", "skills:a"],
            &["note", "skills:a"],
            &["describe", "x"],
            &["review", "x", "--answer"],
        ] {
            let err = old.run(args).unwrap_err();
            assert!(matches!(err, SuitError::Outdated(_)), "{args:?}: {err:?}");
        }
        assert_eq!(old.calls(), vec!["library --json"; 8]);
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
        let message = raw(&["list", "--hang"], Duration::from_millis(300))
            .unwrap_err()
            .to_string();
        assert!(message.contains("did not answer"), "{message}");
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn output_larger_than_a_pipe_does_not_deadlock() {
        let value = raw(&["list", "--big"], Duration::from_secs(20)).unwrap();
        assert_eq!(value["big"].as_str().unwrap().len(), 300000);
    }
}
