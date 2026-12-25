# Releasing strongsuit

The pipeline is tag-driven: pushing `v<version>` builds, tests, publishes to npm through [Trusted Publishing](https://docs.npmjs.com/trusted-publishers) (no token, provenance included), and creates the GitHub release from `RELEASE-NOTES.md`. The tag must match `package.json`'s version or the job refuses.

## One-time setup (before the first release)

npm can only trust a workflow for a package that exists, so the first upload is a pre-release published by hand.

1. **Name check** — `npm view strongsuit` must 404. The name locks to the account at first publish.
2. **First upload** — from a tarball of the release commit with the version set to `1.0.0-rc.0`: `npm publish strongsuit-1.0.0-rc.0.tgz --access public --tag next`, logged in with two-factor authentication.
3. **Trusted publisher** — on npmjs.com, in the package's settings: GitHub Actions, organization `xooxoxxo`, repository `strongsuit`, workflow filename `release.yml`, no environment, and tick **npm publish**. A new entry expires unless a publish succeeds within 2 days.
4. **After 1.0.0 is out** — set publishing access to "Require two-factor authentication and disallow tokens".

## Per release

```bash
npm version <version> --no-git-tag-version   # or edit package.json
# update RELEASE-NOTES.md for the version
git commit -am "release: v<version>"
git tag v<version>
git push origin main --tags
```

## Post-publish verification (per XO-145 acceptance)

```bash
# Cold npx on a clean cache — macOS and Windows
npx --ignore-existing -y strongsuit@latest --version   # older npm: clear ~/.npm/_npx first
suit --version    # after npm install -g strongsuit
```

- Windows leg: run the same in a Windows shell (or a windows-latest workflow_dispatch job).
- **Brew tap** (same tap as collective): add a formula to `xooxoxxo/homebrew-tap` wrapping the npm tarball (`url` = registry tarball for the version, `depends_on "node"`, install via `std_npm_args` or `bin.install_symlink`). Then `brew install xooxoxxo/tap/strongsuit` and `suit --version`.
