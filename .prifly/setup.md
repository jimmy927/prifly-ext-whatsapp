---
setup:
  - "if [ -f bun.lock ]; then bun install --frozen-lockfile; else bun install; fi"
---

A prifly extension (Bun, TypeScript). The one setup step is the install the README names. It is frozen to
`bun.lock` once the repository commits one; the template start has no lock yet, so until then a plain
`bun install` makes it. The tests (`bun test`), `bun run check` (biome) and `bun run typecheck` need nothing else.

What it relies on outside the worktree:
- `bun` on PATH.
- The types, `@prifly/extension-api`, in one of two forms. As the template has it, `link:@prifly/extension-api`
  needs a `bun link` registered once per machine from prifly's `packages/extension-api` (here,
  `~/.bun/install/global/node_modules/@prifly/extension-api` points at `~/src/prifly/packages/extension-api`).
  Once the plugin moves to the git dependency `git+ssh://git@github.com/jimmy927/prifly-extension-api.git#v0.3.0`,
  it needs an ssh key with read access to that private repository.
- Nothing runs at install time: prifly installs extensions with `--ignore-scripts`, and no step here builds anything.
