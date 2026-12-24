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

## Cleaning

- **Vault column**: for each key and environment, filled, empty (declared without a value: Publish would send
  nothing) or absent. Filter "empty in the vault" or "absent from the vault" to see what is left to fill.
- **Fill**: a key empty or absent is filled from the table (password field for a secret); Corral writes it into the
  vault after its confirmation.
- **Publish**: a key missing on GitHub, at another level or with another value is published alone
  (`corral vault publish --repo <r> --env <e> --only <KEY>`, the review of Corral first).
- **Delete from GitHub**: an extra key (neither the vault nor the workflows need it), a copy at the wrong level, or a
  key the vault does not have is deleted from GitHub after a confirmation that says why. **Delete the N extra on
  GitHub** removes every extra of the last check at once. The organization level is never deleted from here: it is
  shared by every repository.

