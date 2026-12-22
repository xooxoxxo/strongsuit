//! Finds the `suit` CLI and runs its allowlisted commands. The app holds no
//! strongsuit rules; everything it knows comes from the JSON `suit` prints.

use std::ffi::{OsStr, OsString};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::Value;
use tauri::Manager;

/// The only commands the frontend may run. `run`, `review` and `install` are
/// not here: they start code or approve it, which stays in a terminal.
const ALLOWED: [&str; 6] = ["library", "list", "edit", "new", "rename", "delete"];

/// Set to a `suit` binary to use it instead of any other.
const ENV_BIN: &str = "STRONGSUIT_SUIT_BIN";

#[derive(Debug)]
pub enum SuitError {
    NotAllowed(String),
    NotFound(String),
    /// `suit` ran and said why it failed.
    Cli(String),
    /// The installed `suit` is too old for this app; holds its stderr.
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
            SuitError::Outdated(stderr) => write!(
                f,
                "this suit is too old for the app; update strongsuit (suit said: {stderr})"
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

/// `{"suit":"/path"}` in `<config_dir>/settings.json`, if it is there.
pub fn setting_from(config_dir: &Path) -> Option<PathBuf> {
    let text = std::fs::read_to_string(config_dir.join("settings.json")).ok()?;
    let settings: Value = serde_json::from_str(&text).ok()?;
    let suit = settings.get("suit")?.as_str()?;
    (!suit.is_empty()).then(|| PathBuf::from(suit))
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

/// Runs `bin args... --json` without a shell and returns the one JSON value it prints.
pub fn run_suit(bin: &Path, args: &[String]) -> Result<Value, SuitError> {
    let command = args.first().map(String::as_str).unwrap_or_default();
    if !ALLOWED.contains(&command) {
        return Err(SuitError::NotAllowed(format!("'suit {command}'")));
    }
    // After `--`, suit would not read the `--json` added below.
    if args.iter().any(|a| a == "--") {
        return Err(SuitError::NotAllowed("a '--' argument".to_string()));
    }

    let output = Command::new(bin)
        .args(args)
        .arg("--json")
        .env("PATH", child_path(bin))
        .stdin(Stdio::null())
        .output()
        .map_err(|e| {
            if bin.exists() {
                SuitError::Failed(format!("could not run {}: {e}", bin.display()))
            } else {
                SuitError::NotFound(format!(" at {}", bin.display()))
            }
        })?;

    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let Ok(value) = serde_json::from_slice::<Value>(&output.stdout) else {
        // An old suit does not know the command, or `library` prints no JSON.
        return Err(
            if command == "library" || stderr.contains("unknown command") {
                SuitError::Outdated(stderr)
            } else {
                SuitError::Failed(format!(
                    "suit {command} failed ({}): {stderr}",
                    output.status
                ))
            },
        );
    };
    if value["state"] == "error" {
        let message = value["message"].as_str().unwrap_or(&stderr);
        return Err(SuitError::Cli(message.to_string()));
    }
    if !output.status.success() {
        return Err(SuitError::Failed(format!(
            "suit {command} failed ({}): {stderr}",
            output.status
        )));
    }
    Ok(value)
}

#[tauri::command]
pub async fn suit(app: tauri::AppHandle, args: Vec<String>) -> Result<Value, String> {
    let config_dir = app.path().app_config_dir().ok();
    // The child process blocks: keep it off the async runtime's threads.
    tauri::async_runtime::spawn_blocking(move || {
        let setting = config_dir.as_deref().and_then(setting_from);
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
    fn old_suit_without_library_is_reported() {
        let message = run(&["library"]).unwrap_err().to_string();
        assert!(message.contains("update strongsuit"), "{message}");
        assert!(message.contains("unknown command 'library'"), "{message}");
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
        assert_eq!(setting_from(&t.0), None);
        fs::write(t.0.join("settings.json"), r#"{"suit":"/x/suit"}"#).unwrap();
        assert_eq!(setting_from(&t.0), Some(PathBuf::from("/x/suit")));
    }
}
