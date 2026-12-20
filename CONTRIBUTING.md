# Contributing to agents-board

Thanks for your interest. agents-board is one person's working tool, built in the open. Contributions are welcome. Replies may take a few days.

## What helps most

- **Bug reports.** Open an issue that says what you did, what you expected and what happened instead.
- **Small fixes.** For typos, docs or a clear bug, open a pull request directly.
- **Features and larger changes.** Open an issue first, so we can agree on the approach before you write code. The design is in [`specs/SPEC.md`](specs/SPEC.md), and changes follow its build plan.

## Making a change

1. Fork the repository and create a branch from `main`.
2. Read [`AGENTS.md`](AGENTS.md). Its rules apply to people as well as agents: server-only data access, row-level security, audit rows, migrations that keep the previous release working, pnpm only.
3. Set up the project as described in the README's "Run it locally" section.
4. Before you open the pull request, run `pnpm typecheck`, `pnpm lint`, `pnpm test:unit` and `pnpm build`. If you have Docker, also run `pnpm test:db` and `pnpm test:e2e`.
5. Open a pull request into `main`, with one change per pull request. Its title follows Conventional Commits with a lowercase subject (`fix: ...`, `feat: ...`, `docs: ...`). Explain what changes and how you checked it.

CI runs on every pull request. For a first-time contributor, a maintainer approves the run before it starts. Only the maintainer merges.

## Security

Please don't report a vulnerability in a public issue. Use GitHub's private vulnerability reporting: the **Security** tab, then **Report a vulnerability**.

## License

By contributing, you agree that your work is released under the [MIT License](LICENSE).
