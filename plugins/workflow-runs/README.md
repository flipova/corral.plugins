# workflow-runs

The runs of the pipelines on the forge, beside the pipelines of Corral (Pipelines and Tools of a repository, and the
menu of Repositories for the fleet).

- **Runs**: a table of the runs of a repository (result, workflow, branch, event, start, duration), with a search, a
  filter (result, workflow, branch, how many) and a selection. Rerun (or only the failed jobs), cancel, delete, one by
  one or the selected ones; each row opens its run on the forge.
- **Clean up**: deletes in bulk the finished runs that failed, were cancelled, or are older than N days (the last run
  of each workflow is kept). A run in progress is never deleted; every deletion is confirmed with the number of runs.
  Four deletions at a time; a very long cleanup stops before the time limit of a command and says what is left.
- **Fleet**: the last run, the failures and the runs in progress of each repository; clean up several at once.
- **Workflows** (GitHub): run (workflow_dispatch, on a branch or tag), enable, disable.

GitHub through `gh` (signed in with `gh auth login`, scope `repo` and `workflow`), GitLab through `glab` (its API:
pipelines list, retry, cancel, delete), chosen from the origin of each repository. Permission: process.
