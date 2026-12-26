# vault-drift

The vault beside what is really published on the forge, for every repository of the fleet (or the one open in the
Vault screen). GitHub, GitLab, Gitea or Forgejo: Corral reads the forge with its own client (the token of
Corral : Forge), the plugin sees names, dates and the values of variables only.

| State | Meaning |
|---|---|
| missing on the forge | the vault has the key and Publish would send it there; the forge does not have it |
| not at its level | published, but at the repository level instead of the environment (or the reverse) |
| different value | a variable whose value on the forge is not the one of the vault |
| not in the vault | read by the workflows (`vars.X`, `secrets.X`), absent from the vault: on the forge only, or nowhere |
| duplicate | a second copy of a key the vault puts elsewhere, with whether it is read (below) |
| unused environment | in a deployment environment no workflow of the repository runs in (read in `.github/workflows`, `.gitea/workflows`, `.forgejo/workflows`, `.gitlab-ci.yml`) |
| read by no pipeline | the vault has it, no workflow of the repository names it: Publish does not send it, the copy on the forge serves nothing and can go (a key used at run time belongs to the platform that runs the code: Supabase, Cloudflare…) |
| read by the pipeline | read by the workflows and set on the forge itself, not in the vault (`CORRAL_RUNS_ON`, written by the *runners* plugin): kept, never offered for deletion |
| extra on the forge | known neither to the vault nor to the workflows |
| older than N days | published more than `DRIFT_STALE_DAYS` days ago (corral.env, default 180) |

Every key of the repository, its environments and Dependabot has a line. Before 2.4, a key the vault knows but no
workflow reads was left out without a word, and `CORRAL_RUNS_ON` was called extra.

A workflow can take keys without naming them (`secrets: inherit`, `toJSON(secrets)`), and a GitLab script reads `$KEY`
without declaring it: the line then says to check, and the bulk cleaning leaves it. It also leaves a secret whose value
is not in the vault: the forge has the only copy.

## Duplicates: relevant or not

The vault plan says where each key belongs; a copy anywhere else is a duplicate, and the line says whether a job can read it:

- **repository copy, environment copies in every environment that needs it**: the environment value wins in each job
  that runs in an environment, and the vault puts the key nowhere at the repository level: no job reads that copy,
  it can go (the case of `CLOUDFLARE_API_TOKEN` at the repository level beside `staging` and `production`).
- **environment copy of a key the vault keeps at the repository level**: it overrides the repository value in that
  environment, and the two may differ: it can go.
- **Dependabot copy** the vault does not send: it can go.
- **repository copy overriding the organization one**: kept (the organization value is shared by other repositories),
  said on the organization line.

## Cleaning

- **Vault column**: for each key and environment, filled, empty (declared without a value) or absent.
- **Fill**: a key empty or absent is filled from the table; Corral writes it into the vault after its confirmation.
- **Copy to the vault**: a key the workflows read that only the forge holds (not in the vault, on the forge only).
  A variable is copied with its value, read on the forge by Corral; a secret cannot be read back from any forge, so
  its value is pasted in the field (empty: declared in the vault, to fill). Corral asks before writing, and a value
  the vault already holds is kept.
- **Publish**: a key missing on the forge, at another level or with another value is published alone
  (`corral vault publish --repo <r> --env <e> --only <KEY>`, the review of Corral first).
- **Delete from the forge**: one line (an extra, a copy at the wrong level, a duplicate, an unused environment, a key
  the vault does not have). **Delete selected candidates** removes only selected extras, duplicates considered redundant, keys of unused environments and keys no pipeline reads. Corral asks first, naming each key. The organization level is never deleted
  from here.

- **Where**: Vault screen, next to Publish (the repository shown); Home (the whole fleet).
- **Permissions**: forge (names of the CI keys, deleting, through Corral), files (the workflows, for the environments
  they run in), vault (where Publish sends each key and the comparison of variables, names only), corral (Publish).
- **Values**: a forge never gives back the value of a secret, so secrets are compared by name and date; variables are
  compared with the vault by Corral, and no value of the vault reaches the plugin.

## Filter and select

Use the State, Repository, Kind, Level or Vault environment filters plus search. Tick individual rows or select
the filtered results, then use **Delete selected candidates**, **Publish selection**, or **Copy / declare selection**.
The delete operation rechecks the selected candidates and keeps organization-level entries, incomplete scans and
rows that are not removable. It never silently falls back to all rows. Publication groups selected filled keys
by repository and vault environment; Corral reviews each batch. Copying reads available variable values; secrets
are declared to fill, because a forge never returns them. Existing vault values remain intact. Filter-scoped
selection (hidden picks automatically discarded) needs the updated Corral table renderer; with older Corral,
clear previous selections before changing filters. Limits: 200 deletions or 500 vault entries per batch.
