# vault-drift

The vault beside what is really published on GitHub, for every repository of the fleet (or the one open in the Vault screen).

| State | Meaning |
|---|---|
| missing on GitHub | the vault has the key and Publish would send it there; GitHub does not have it |
| not at its level | published, but at the repository level instead of the environment (or the reverse) |
| different value | a variable whose value on GitHub is not the one of the vault |
| not in the vault | read by the workflows (`vars.X`, `secrets.X`), absent from the vault: on GitHub only, or nowhere |
| extra on GitHub | known neither to the vault nor to the workflows |
| older than N days | published more than `DRIFT_STALE_DAYS` days ago (corral.env, default 180) |

- **Where**: Vault screen, next to Publish (the repository shown); Home (the whole fleet).
- **Actions**: Publish on a line opens the Publish review of Corral for that repository and environment; the link of a line opens the secrets page of the repository on GitHub. Filters by state and by repository.
- **Permissions**: process (`gh api` and `git remote`), vault (where Publish sends each key and the comparison of variables, names only), corral (Publish).
- **Values**: GitHub never gives back the value of a secret, so secrets are compared by name and date; variables are compared with the vault by Corral, and no value of the vault reaches the plugin.
- **Needs**: the GitHub CLI signed in (`gh auth login`) with access to the secrets of the repositories (admin of the repository).
