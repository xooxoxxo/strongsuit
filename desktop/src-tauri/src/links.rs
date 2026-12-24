//! Opens a web link in the user's browser. Nothing else is opened.

use std::path::Path;
use std::process::Command;

use tauri::Url;

/// `url` as parsed, if it is an `http` or `https` link to a host.
fn web_url(url: &str) -> Result<String, String> {
    let refused = || {
        format!(
            "the app only opens http and https links, not '{}'",
            url.escape_debug()
        )
    };
    // The parser would drop some of these without a word.
    if url.chars().any(char::is_control) {
        return Err(refused());
    }
    let parsed = Url::parse(url).map_err(|_| refused())?;
    let web = matches!(parsed.scheme(), "http" | "https");
    if !web || parsed.host_str().is_none_or(str::is_empty) {
        return Err(refused());
    }
    Ok(parsed.into())
}

fn open_with(opener: &Path, url: &str) -> Result<(), String> {
    let url = web_url(url)?;
    let status = Command::new(opener)
        .arg(url)
        .status()
        .map_err(|e| format!("could not open the link: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("could not open the link ({status})"))
    }
}

#[tauri::command]
pub async fn open_link(url: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || open_with(Path::new("/usr/bin/open"), &url))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn web_links_are_passed_on_as_parsed() {
        for (url, opened) in [
            (
                "https://example.com/a?b=1&c=2#d",
                "https://example.com/a?b=1&c=2#d",
            ),
            ("http://example.com", "http://example.com/"),
            ("HTTPS://Example.com/x y", "https://example.com/x%20y"),
        ] {
            assert_eq!(web_url(url).unwrap(), opened, "{url}");
        }
    }

    #[test]
    fn everything_else_is_refused() {
        for url in [
            "",
            "example.com",
            "//example.com",
            "/etc/passwd",
            "-a Calculator",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,x",
            "mailto:a@example.com",
            "x-apple.systempreferences:",
            "ssh://example.com",
            "http://",
            "https:///",
            "http://exa mple.com",
            "http://example.com/\n",
            "http://exa\tmple.com",
            "https://example.com/\u{0}",
            "https://example.com/\u{7f}",
        ] {
            assert!(web_url(url).is_err(), "{url:?}");
        }
    }

    #[test]
    fn the_opener_gets_the_url_as_one_argument_without_a_shell() {
        let dir = std::env::temp_dir().join(format!("suit-link-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let opener = dir.join("open");
        let target = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fake-open.sh");
        std::os::unix::fs::symlink(target, &opener).unwrap();

        open_with(&opener, "https://example.com/$(id);x").unwrap();
        assert!(open_with(&opener, "file:///etc").is_err());
        let log = fs::read_to_string(opener.with_extension("log")).unwrap();
        assert_eq!(log, "1 https://example.com/$(id);x\n");
        assert!(open_with(&dir.join("gone"), "https://example.com").is_err());
        fs::remove_dir_all(dir).unwrap();
    }
}
