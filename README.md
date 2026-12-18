# pi-issue-workflow

A [Pi](https://pi.dev) extension providing a `/workon` command for starting and continuing work on **GitHub** (`gh`) and **GitLab** (`glab`) issues.

The forge is detected automatically from your git remote (`github.com` / GitHub Enterprise via `gh`, `gitlab.*` / self-hosted GitLab via `glab`).

## Requirements

- `git`
- [`gh`](https://cli.github.com/) (authenticated via `gh auth login`) for GitHub repositories
- [`glab`](https://gitlab.com/gitlab-org/cli) (authenticated via `glab auth login`) for GitLab repositories

## Installation

```bash
pi install https://github.com/constantinius/pi-issue-workflow
```

Or via SSH:

```bash
pi install git:git@github.com:constantinius/pi-issue-workflow.git
```

Update to the latest version anytime with:

```bash
pi update --extensions
```

## Usage

- **`/workon`** — Opens an interactive, searchable picker of open issues (`#id`, title, labels, and `[continue]` status), sorted by priority (in-progress branches/sessions first, then your `To Do` / assigned issues, unassigned issues, and others).
- **`/workon <space>` / `Tab`** — Shows inline argument completions directly in the Pi editor.
- **`/workon <filter>`** — Opens the interactive picker pre-filtered by `<filter>`.
- **`/workon <id>`** (or `/workon #<id>`) — Starts or continues working on issue `<id>` in the current repository:
  - **Start flow** (no `issue/<id>-*` branch yet): fetches latest remote refs, checks out the repository's default branch (`main` / `master`), pulls latest changes (`--ff-only`), creates `issue/<id>-<slug>`, assigns the issue to `@me`, creates or switches to a `<repo>-<id>: <title>` Pi session, and posts the issue description & comments into the session.
  - **Continue flow** (`issue/<id>-*` branch exists locally or on remote): fetches latest remote refs, checks out the branch, pulls latest remote changes (`--ff-only`) when the branch exists on remote, ensures `@me` is assigned, switches to (or creates) the `<repo>-<id>: <title>` Pi session, and posts the issue details along with `git status` and recent commits.
- **`/workon <issue-url>`** (or paste a GitHub / GitLab issue link into the `/workon` picker) — Starts or continues working on an issue linked by URL, even when the issue lives in **another repository** (including across GitHub and GitLab or self-hosted instances; supports `.../issues/<id>`, `.../-/issues/<id>`, and GitLab `.../-/work_items/<id>`):
  - If the link points to the current repository, it uses the standard `issue/<id>-<slug>` branch and `<repo>-<id>: <title>` session seamlessly.
  - If the link points to another repository, it fetches and assigns the issue via `-R` against that repository, avoids branch/session collisions by naming the branch `issue/<external-repo>-<id>-<slug>` and the session `<repo> (<external-repo>#<id>): <title>`, and includes the external repository reference and URL in the session context. Passing the same issue link again continues that branch and conversation.
