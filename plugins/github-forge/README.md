# GitHub forge

Publishes the vault to GitHub through the GitHub CLI (`gh auth login` once), each entry at its own level:

- **repository**: what every job reads, the checks and installs included (`ORG_READ_TOKEN`, `CORRAL_PACKAGES_TOKEN`, `CORRAL_RUNS_ON`): a key the workflows read outside a job with `environment:` goes there;
- **environment** (`staging`, `production`): what only the deliveries read, or a value that changes from one environment to the other;
- **organization**: on request, and offered only where GitHub lets it reach the repository (public repository, or a paid plan);
- **Dependabot**: its own store, for the secrets `.github/dependabot.yml` names (private registries).

When the plugin is enabled, the **Publish** button of the Vault screen goes through it; without it, Corral publishes through the GitHub API with the same levels.

Commands: `publish`, `remote` (every level of a repository compared with the vault), `set` and `delete` (one variable or secret), `clean` (what neither the vault nor the pipeline knows). A secret is given to `gh` on its standard input, never as an argument.

Permissions: `process` (gh, git), `vault`.

Publish takes `--only KEY[,KEY]` (from `corral vault publish --only`): these keys alone, still with the review and the confirmation.

## Filtered inventory and batch actions

**On GitHub…** opens the inventory table. Filter by state (including duplicate outside a planned level,
multiple copies, missing or extra), kind, level or environment; search by name. Tick individual rows or
select all filtered results. **Delete selection** lists the exact secret/variable and level before deleting;
organization entries and a selection that would delete every copy of a duplicated key are kept. **Publish
selection** uses selected names present in the vault, your chosen vault environment and their planned levels.
**Clean up GitHub** opens the same table filtered to extras; it does not delete anything automatically.
Filter-scoped selection needs the updated Corral table renderer; on older Corral clear old picks before
changing filters. A multiple-copy key is not necessarily a redundant key, so inspect its plan before deletion.
