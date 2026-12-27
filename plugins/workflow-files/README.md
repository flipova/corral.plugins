# workflow-files

The workflow files of a repository beside what its forge has registered, and what to delete among them. In Pipelines of
a repository: **Workflow files** (Runs tab with Corral 3.4.6 or later, and Contract and pipeline tab).

| State | Meaning |
|---|---|
| in place | on the default branch, and read by the forge (called by another file, or written by Corral, when it says so) |
| disabled | on the default branch, disabled on the forge |
| file deleted | no file on any branch: the forge lists it until its last run is deleted |
| on another branch | registered by a run, its file is not on the default branch |
| not read here | a pipeline file for another forge (`.gitlab-ci.yml` on GitHub…), or a folder that Gitea or Forgejo skips |
| run by the forge | no file: Dependabot, Pages, code scanning… turned on in the settings of the repository |

- **Delete**: the files, through a pull request (merge request on GitLab) or a commit on the default branch, and their
  runs if wanted. The commit is made with git on top of `origin`: the working folder and the index are not touched, the
  push is never forced. A refused push deletes nothing, runs included.
- **Delete the runs**, **Remove the N without file**: the finished runs with their logs. A workflow without file then
  leaves the list of the forge.
- **Disable**, **Enable** (GitHub, Gitea): the alternative to a deletion.

Every deletion is confirmed first with its list and the number of runs. The confirmation also says when a file is called
by another one that stays, when Corral writes it from `ci/ci.yml`, and when Gitea or Forgejo would read another folder
once the first is empty. A run in progress is never deleted. A long deletion stops before the time limit of a command and
says what is left.

A pull request can wait for a check of the workflow that was deleted: remove it from the required checks of the branch.

On GitLab a project has one pipeline: every run belongs to `.gitlab-ci.yml`. A path of its own in the settings
(`ci_config_path`) is not read.

Needs: the repository cloned, git allowed to push, and a token of Corral that may delete runs (GitHub `repo`, GitLab
`api` as owner, Gitea and Forgejo `write:repository`). On GitHub the pull request is opened by `gh` when it is signed in;
otherwise, and on Gitea and Forgejo, the branch is pushed and the link to open it is given. Permissions: process, forge.
