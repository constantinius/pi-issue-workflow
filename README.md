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
- **`/workon <id>`** (or `/workon #<id>`) — Starts or continues working on issue `<id>` directly:
  - **Start flow** (no `issue/<id>-*` branch yet): fetches latest remote refs, checks out the repository's default branch (`main` / `master`), pulls latest changes (`--ff-only`), creates `issue/<id>-<slug>`, assigns the issue to `@me`, creates or switches to a `<repo>-<id>: <title>` Pi session, and posts the issue description & comments into the session.
  - **Continue flow** (`issue/<id>-*` branch exists locally or on remote): fetches latest remote refs, checks out the branch, pulls latest remote changes (`--ff-only`) when the branch exists on remote, ensures `@me` is assigned, switches to (or creates) the `<repo>-<id>: <title>` Pi session, and posts the issue details along with `git status` and recent commits.
