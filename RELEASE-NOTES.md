# strongsuit 1.0.1

Update with `npm install -g strongsuit@1.0.1`. Suits you already approved keep their approvals.

## What changed

- **Claude Code no longer warns about the `Write` rule at startup.** The `Edit` rule still blocks writes to strongsuit's own folder on macOS and Linux.
- **Each `suit init` backup gets its own folder.** Even two backups made in the same millisecond never overwrite each other. `suit restore` still finds the newest backup and can read backups from 1.0.0.
- **`suit info` shows more of the command.** You can now see the package name in `npx -p some-pkg`, Docker ports like `-p 8080:80` and numeric user and group IDs like `-u 1000:1000`. It still hides values it recognises as credentials. Check the output before you share it.
- **The [getting-started guide](https://xooxoxxo.github.io/strongsuit/guide/getting-started.html) now walks you through one session.** Make a suit with `suit new`, review it, run it on Claude Code or Codex, then use `suit resume` from the same directory.
- **The Node requirement now matches what the CLI's dependencies already needed.** Use Node 20.17+ on 20.x, 22.13+ on 22.x, or any release from 23.5 onward.
