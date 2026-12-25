# Git Studio

Open **Repositories → Git Studio** in the toolbar (menu on older hosts) (select repositories first to restrict the list), or **Repository tools → Git Studio** on an individual clone. The view opens in Corral's own plugin editor, with repository-scoped tabs and a separate action toolbar on recent Corral versions. Older hosts render the navigation as normal buttons.

| Section | Supported operations |
| --- | --- |
| Repositories | status with branch, upstream and ahead/behind, clone/import via existing Corral flow, local init in an existing folder, filtered bulk fetch and fast-forward pull |
| Changes | inspect index and working-tree patches, stage/unstage individual or filtered selected files, commit index, explicitly discard tracked unstaged edits, file history and blame |
| Branches | local and remote-tracking branches, switch local branch, track a remote branch, create from ref, rename, delete merged local branches only, merge, rebase, compare, fetch, FF-only pull, push |
| History | latest 200 commits, commit patch, cherry-pick, revert, branch recovery, annotated tag |
| Stashes | list and inspect, save tracked (optionally include untracked), apply, pop, drop |
| Tags | local annotated tag creation, inspect, explicit unforced publication, local deletion |
| Recovery | reflog, recover as a new branch, soft/mixed reset with recovery branch |
| More | local remote add/rename/remove and fetch, worktree inventory, file inspection, bisect start/good/bad/skip/reset/log, conflict continue/abort controls |

Git Studio invokes the installed Git executable through Corral's process API with argument arrays, not an arbitrary shell. It requires the `process` and `corral` permissions. It works with local clones regardless of forge; existing remotes and local Git authentication are used. It does not read or store vault values.

All mutations require explicit confirmation. Row selections are re-read; a changed branch, HEAD, status, stash or selected ref invalidates the action. Commit and discard also recheck their patch. Untracked files are never discarded; ignored files are never stashed. Rebase and reset preserve the previous HEAD in a local `corral/recovery-...` branch. No hard reset, force push, remote deletion or unmerged branch deletion is exposed. Pull is FF-only. Merge/rebase/cherry-pick/revert stop on conflict; resolve in VS Code Source Control, stage the files and use Git actions to continue or abort. Git Studio does not bypass Git hooks or branch protection.

Patch previews are read-only and limited to 1,200 lines / 200 kB; no hunk staging or inline conflict editor. Worktrees are read-only. Operations that require interactive Git editors (interactive rebase, merge-commit cherry-pick/revert with mainline selection) are not exposed. The existing Branch operations plugin remains available on the graph. The view labels are initially English, while the entry points and manifest are translated to French.

Local test repositories only: run `node --test plugins/git-studio/test/*.test.cjs` from the plugin library.
