# forge-settings

Checks and applies the settings of the forge that the conformity of Corral cannot see in the files.

| Setting | GitHub | GitLab |
|---|---|---|
| Default branch | ruleset: pull request, N approvals (FORGE_POLICY_APPROVALS, 1 by default), no deletion, no force push, organization admins may bypass | protected branch: merge requests only, approvals (Premium) |
| Version tags | ruleset on v* and @scope/name@*: no deletion, no move | protected tags v* |
| Dependencies | Dependabot alerts and security updates | |
| Secrets | secret scanning, push protection (private repositories need GitHub Secret Protection) | |
| Reports | private vulnerability reporting (public repositories) | |
| Workflows | default token read-only, may open pull requests (the repairs of Corral need it) | pipeline must succeed |
| Merging | squash titled by the pull request, auto-merge, delete branches after merge | squash by default, threads resolved, delete branches |
| Repository | wiki off, a description and topics | wiki off |

- **Where**: Security screen of a repository, Protection card (Forge settings); Repositories menu for the fleet: the repositories selected there are checked at once, otherwise a table lets you choose them (a selection, the last ones checked, or all), since each takes a dozen calls to the forge.
- **One setting everywhere**: `corral plugin run forge-settings one --setting delete-branch` applies that one to the whole fleet and leaves the others as they are (`--names a,b` for some repositories). Read first, confirmed once.
- **Permissions**: process (gh or glab).
- **Needs**: `gh auth login` (an account allowed to administer the repositories) or `glab auth login`.
- **Policy**: `FORGE_POLICY_APPROVALS` and `FORGE_POLICY_SKIP` (ids of the table, comma-separated) in corral.env.

A setting the forge refuses (plan, rights) is reported with its reason; nothing is forced, every change is confirmed first.
