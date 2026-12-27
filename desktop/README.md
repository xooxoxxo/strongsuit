# Strongsuit desktop

A small macOS app that shows your [strongsuit](../README.md) library as a tick
grid: one row per item (skills, commands, agents, rules, MCP servers), one
column per suit.

- Click a cell to add an item to a suit or take it out. A skill that is only in
  `~/.claude/skills` is copied into the library when you first add it.
- Create, rename and delete suits. Search, filter by kind, hide unused rows.
- Arrow keys move between cells, Space ticks, `/` goes to search.
- Closing or quitting waits for edits still being saved. Quit from the Dock and
  logout don't wait.
- Items a suit gets from a parent (`extends`), and read-only suits, can't be
  changed here.

**Ticking, unticking or renaming rewrites the suit's `suit.yaml`.** Key order is
normalized and YAML comments are lost.

The app holds no rules of its own: it runs `suit library`, `list`, `edit`,
`new`, `rename` and `delete`. It never runs, installs or approves anything, so
after a change, review the suit in a terminal (`suit review <suit>`).

## You need `suit`

The app is built from source; it is not part of the npm package. It runs the
`suit` command, so install that first:

```bash
npm install -g strongsuit
```

To build both the CLI and the desktop app, use Node 20.19+ on 20.x,
22.13+ on 22.x, or any release from 23.5 onward. The CLI alone also runs
on Node 20.17 and 20.18.

To run `suit` from this clone, link it after building it.

```bash
# in the repo root
npm ci
npm run build
npm link        # puts `suit` on your PATH, pointing at this clone
```

`npm link` replaces a globally installed `strongsuit` for the same Node.

### How the app finds it

The first of these wins:

1. The `STRONGSUIT_SUIT_BIN` environment variable.
2. `"suit"` in `~/Library/Application Support/dev.strongsuit.desktop/settings.json`:

   ```json
   { "suit": "/absolute/path/to/suit" }
   ```

3. `suit` on `PATH`.
4. `suit` in `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`,
   `~/.npm-global/bin`, `~/.volta/bin`, then `~/.nvm/versions/node/*/bin`
   (newest Node first).

A path chosen by 1 or 2 must be absolute and executable; the app does not fall
back to another `suit` if it isn't. If you point it at the built `dist/bin.js`
instead of using `npm link`, run `chmod +x dist/bin.js` first: the build does not
set that bit. An app opened from Finder does not see your shell's variables or
`PATH`, so use `settings.json` if your `suit` is somewhere else.

## Develop and build

You need the Xcode command line tools, Rust, and the Tauri CLI:

```bash
cargo install tauri-cli --version 2.13.1 --locked
```

Then, in `desktop/`:

```bash
npm ci
cargo tauri dev      # run the app with live reload
cargo tauri build    # builds src-tauri/target/release/bundle/macos/Strongsuit.app
npm test             # UI tests
```

For the Rust tests, build the UI first (`npm run build`), then run
`cargo test --locked --manifest-path src-tauri/Cargo.toml`.

The build is **not signed or notarized**. If macOS blocks a copy you moved from
another machine, allow it under System Settings → Privacy & Security.

## Dependencies

New versions must be at least 5 days old.

- npm: `.npmrc` sets `min-release-age=5`, which needs npm 11.10 or later. Older
  npm ignores it, so check your version before you add or update a package.
- Cargo: that setting does not cover crates. Versions in `Cargo.toml` are exact
  and `Cargo.lock` is committed. A bare `cargo update` can pull in releases
  published today: update one crate at a time, check the publish date of every
  version the lock file diff adds, and keep building with `--locked`.
