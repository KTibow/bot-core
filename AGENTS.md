# Working on bot-core

**Push as you go.** GitHub is a mirror of this folder, not a project with a contribution process: commit finished work
straight to `main` and push it. No branches, no PRs, no asking first.

- Bots run from this folder, and several agents edit it. Read a file again right before you change it, and `git add` only
  your own files.
- Run `node --test` before you commit.
- It's public. No names, servers, quotes, ids or real data, in commit messages either. If the push is refused for that, fix
  what it names.

[README.md](README.md) explains how it's put together, and [agent/changing.md](agent/changing.md) has the rules for a bot
changing itself, including what to ask about first.
