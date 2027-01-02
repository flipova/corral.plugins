# env-matrix

A grid repository × environment × key, for the fleet or one repository: what each repository needs beside what the vault holds.

| Cell | Meaning |
|---|---|
| set (green) | the vault gives the repository a value in this environment (shared or its own) |
| to fill (red, amber in dev) | the key is in the vault without a value for this environment |
| undefined | left without a value on purpose in the vault: counted as complete |
| missing (red, amber in dev) | the key is not in the vault for this environment |
| empty | the repository does not need it there |

- **What is needed**: the key table of `ENVIRONMENT.md`, and the keys the workflows read (`vars.X`, `secrets.X`) that the vault lacks, needed in every environment but dev (`CORRAL_ENVIRONMENTS`).
- **Red**: a deployment to staging or prod would miss the key. Filters: breaks prod, breaks staging, missing in dev, complete; and by repository.
- **Fill** (on a line): one field per environment that lacks the key, written where the vault has none; an empty field adds it as to fill. **Declare the selection as to fill**: the missing environments of the selected lines, without values.
- **Where**: Vault screen, next to Publish (the repository shown); Home (the whole fleet).
- **Permissions**: files (ENVIRONMENT.md), vault (names only; values typed in the form are written by Corral).
