---
type: architecture
status: proposed
owner: tech-lead
updated: 2026-12-30
---

# Branch protection for `main`

A proposal. Nothing here is applied. Applying it is the owner's step (see "How to apply it"); no agent changes a repository setting.

A merge to `main` is a release: the Vercel production build runs on every merge and applies the migrations (`AGENTS.md`, `docs/tech/database.md`). That is why the rules on `main` matter more than on most branches.

## Today

### What GitHub enforces on `main`

Nothing. Read on 2026-12-30 with the owner's own `gh` credentials, with plain GET calls on `repos/cruzpeak/agents-board`:

| Read | Answer |
| --- | --- |
| Repository object | public; default branch `main`; owner type User; merge commits, squash and rebase all allowed; auto-merge off; branches not deleted on merge; "Update branch" button setting off |
| `branches/main/protection` | 404 "Branch not protected" |
| `rulesets` | `[]` |
| `rules/branches/main` | `[]` (no rule of any kind applies to `main`) |
| `private-vulnerability-reporting` | `{"enabled":false}` |
| `actions/permissions` | Actions enabled, all actions allowed |
| `collaborators` | `cruzpeak` (admin) and `SanistayGrokBot` (write, no admin) |

Anyone with write access can merge any pull request, push straight to `main`, force-push it or delete it, with or without green checks. `.github/CODEOWNERS` names `@cruzpeak` for every file, but a code-owner review is enforced only by a rule that requires it, and there is none.

### What stands in for it

- The rule in `AGENTS.md` (Workflow): "Agents never merge."
- The `deny` list in `.claude/settings.json`: `gh pr merge`, with `-R`/`--repo` variants; `gh api` calls on `pulls/*/merge`; GraphQL `mergePullRequest` and `enablePullRequestAutoMerge`; the GitHub MCP `merge_pull_request`; `git push` to `main`; `git push` with `--force`, `-f` or a `+` refspec; `git reset --hard`; `git clean`.

### What those do not cover

- They are settings of Claude Code. They bind only a Claude Code session that loads this repository's `.claude/settings.json`. They do not bind the GitHub web page, a terminal outside Claude Code, another tool or another bot. What else runs here: the repository's own files show Claude Code sessions (local and cloud, decision 30) and the Grok bot (`SanistayGrokBot`, a collaborator with write access, decision 31). `AGENTS.md` itself only says "Claude Code loads it by path" for the rule files; the repository's docs do not say that cloud sessions load `.claude/settings.json`. Whether they do is not verified here.
- They match command text. Forms the patterns do not name are not blocked, for example `git push` with no arguments from a checked-out `main`, or `git push origin HEAD:refs/heads/main`. This was read from the patterns, not tested.
- Agents that act as the owner use the owner's GitHub credentials, so GitHub cannot tell an agent from the owner. Two cases from the repository's own record (read with `gh`, 2026-12-30): pull request #6 was marked "ready for review" on 2026-12-29 at 23:42 UTC, while its last fix round was still running and it conflicted with `main`, and the timeline records the actor as `cruzpeak`, the same as for the owner; and pull request #7 was opened from a cloud Project thread (branch `claude/project-thread-iv735t`), yet GitHub lists its author as `cruzpeak` (its body carries a comment naming `SanistayGrokBot`, but that is text, not something GitHub enforces). The record cannot say who acted. The Grok bot is a separate identity, but its write access is enough to merge today.
- Nothing stops a merge with red or unfinished checks. `CI` and `Conventional Commits` report, and the owner reads them (`specs/SPEC.md`).
- On 2026-12-08 a stacked pull request was merged into its parent branch and not into `main`, three times (#39, #40, #41; `docs/milestones/milestone-3.md`). Only a rule in `AGENTS.md` prevents it.

## The proposal

One ruleset, "Protect main", on the default branch, with enforcement Active.

**Why a ruleset and not classic branch protection.** For this repository they cover the same ground: a required pull request, required checks, no force push, no deletion. A ruleset adds a bypass list that names who may skip it, and several rulesets can apply together. Classic protection is simpler to read but there is nothing here it does better. Both are available on a public repository (to be confirmed in the settings screen for this account).

| Setting | Value | What it protects against |
| --- | --- | --- |
| Target | Default branch (`main`) | Rules that follow the branch if it is ever renamed |
| Enforcement | Active | A ruleset that is saved but does nothing |
| Bypass list | Empty | A rule that the person in a hurry skips. The owner is an admin and can still edit or switch off the ruleset in the settings, so there is no lock-out (to be confirmed in the settings screen). Cost: a merge with a failing check needs a visible change to the ruleset first |
| Who can merge | Anyone with write access, once the rules pass | Nothing more is expressible. See "What a ruleset cannot do here" |
| Require a pull request before merging | On | A direct push to `main`, which would skip CI and reach production. Also the failure "an agent pushed to `main`" that the deny rules only catch inside Claude Code |
| Required approvals | 0 | With 1, the owner could never merge his own pull request: GitHub does not let an author approve their own. The owner is the only person, so 1 would block every merge or force a bypass |
| Require review from Code Owners | Off | `CODEOWNERS` names the owner for every file; with the owner as the author it would block the same way as an approval |
| Dismiss stale approvals, require last-push approval, conversation resolution | Off | Not useful with 0 approvals. Revisit when a second person joins |
| Require status checks to pass | On, with `CI` and `Conventional Commits` | Merging red or unfinished work. `CI` is the single job that passes only when `Checks`, the database shards and the browser shards all passed (`.github/workflows/ci.yml`); requiring it alone covers all of them. `Conventional Commits` (`.github/workflows/pr-title.yml`) checks the title that becomes the merge commit's subject |
| Docs-only pull requests | Need no special case | `ci.yml` has no path filter, so `CI` also runs on a pull request that only changes documents. A required check that never runs would block the merge forever; here that does not happen. If a path filter is ever added, `CI` must still run |
| Require branches to be up to date | Off | With it on, every merge makes each other open pull request stale: update, wait for the full CI again (database and browser shards), then merge. That is a real cost with several pull requests open. What it prevents is two green pull requests that break `main` together; CI also runs on `main` after each merge and would show it. Revisit if that happens |
| Block force pushes | On | Rewriting `main`'s history, which drops merged work and makes a release unreproducible |
| Restrict deletions | On | Deleting `main` by mistake |
| Require linear history | Off | This repository merges with merge commits ("Merge pull request #n") and takes a branch's fixes by merge commit. Requiring linear history allows only squash or rebase merges, so the owner's usual merge would be refused and a stacked branch that was squashed into its parent would conflict with the pull requests above it |
| Allowed merge methods | Merge commit only | A squash or rebase of a branch that others are stacked on rewrites its commits and makes the next pull request conflict. Matches how the repository is merged today. Optional; to be confirmed that the ruleset offers this for this account |
| Required deployments, signed commits, code scanning | Off | Not needed now: the Vercel build already runs on `main`, and nothing in the repository asks for signed commits |

**What this does not fix: a stacked pull request merged into its parent.** The base branch is not `main`, so the ruleset on `main` does not apply to that merge. The `AGENTS.md` rule stays. A second ruleset targeting `**/*` would also need pull requests and `CI` on every branch; that is not proposed, because every working branch would then need a pull request before anything lands on it.

## What a ruleset cannot do here

It cannot make "agents never merge" true by itself. A ruleset decides what a merge needs, not who clicks. While an agent holds the owner's credentials, or a collaborator with write access, it can merge any pull request whose checks are green. A repository owned by a personal account has two levels, the owner and collaborators, and a collaborator can "create, merge, and close pull requests" (GitHub's "Permission levels for a personal account repository"). Collaborators cannot be given read-only access there, so there is no collaborator level that cannot merge. The five roles (read, triage, write, maintain, admin) belong to repositories owned by an organization.

What would make it true is outside this proposal, and is an option for the owner: a separate GitHub identity for agents that cannot merge. On a personal repository GitHub's documentation lists no collaborator level that can push branches but not merge, so this is not available there. The documented alternatives are:
- Move the repository to an organization. There, the documented Read, Triage and Moderate roles can send pull requests from forks but cannot push or merge; Write can push branches and merge. Whether a role can push branches and open pull requests from them without merging is not documented in what was read, so it is to be confirmed. Plan limits and the cost of moving are to be confirmed (decision 7 and decision 31 discuss organizations and plans).
- Keep the repository personal and give the agent identity no collaborator access, so it works from a fork and opens pull requests from there (the repository is public, and the page read documents pull requests from forks only for collaborators and organization roles; that this works for a non-collaborator account, and fits the claude.ai connection, is to be confirmed).

Either way the agents would use that identity and never the owner's. It costs a second identity to keep, and decision 31 records that the owner chose one GitHub connection for claude.ai.

## How to apply it

These steps are the owner's. No agent applies them.

1. Open the repository on GitHub, then Settings, then Rules, then Rulesets.
2. New ruleset, then New branch ruleset. Name it "Protect main". Set Enforcement status to Active.
3. Leave the bypass list empty.
4. Target branches: add target, Include default branch.
5. Under Branch rules, tick: Restrict deletions; Require a pull request before merging (required approvals 0; if offered, allowed merge methods: Merge only); Require status checks to pass (add `CI` and `Conventional Commits`; leave "Require branches to be up to date" off); Block force pushes.
6. Leave Require linear history and Require signed commits unticked.
7. Create.
8. Open a throwaway draft pull request and check that the merge button waits for both checks. Do not test by pushing to `main`.

To confirm afterwards, read-only (the coordinator can run it):

```
gh api repos/cruzpeak/agents-board/rules/branches/main --jq '.[].type'
gh api repos/cruzpeak/agents-board/rulesets --jq '.[] | {name, enforcement}'
```

The first should list `deletion`, `non_fast_forward`, `pull_request` and `required_status_checks`. It is empty today.

## Open questions for the owner

1. **Required approvals: 0 or 1?** Recommend 0 while you are the only person. With 1 you cannot merge your own pull requests. Revisit when a second person joins.
2. **Require `Conventional Commits` as well as `CI`?** Recommend yes. It is cheap, runs on every pull request, and keeps merge subjects usable. Editing a title re-runs it.
3. **Up to date before merging?** Recommend off now and on if two green pull requests ever break `main` together.
4. **Bypass list empty?** Recommend empty. You can still change the ruleset in the settings. The cost is one extra step to merge an urgent change with a red check.
5. **Merge commit only?** Recommend yes, to match the repository's stacked-branch habit. Skip it if you want squash for single pull requests.
6. **A separate identity for agents without merge rights?** Recommend looking at it before more agents are added (milestone 5), because it is the only thing that makes "agents never merge" a GitHub rule. On a personal repository it means a fork workflow or moving to an organization; no collaborator level lacks merge rights. It is not part of this proposal.
7. **The CruzPeak site repository.** It was not read. Decision 31 says a private repository on a free personal account cannot be protected. Check it and, if it is public, repeat this proposal there.
