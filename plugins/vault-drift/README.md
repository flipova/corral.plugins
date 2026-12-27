# vault-drift

The vault beside what is really published on the forge, for **one repository at a time**: the one open in the Vault screen,
or the one chosen in the list at the top. The others are not read. GitHub, GitLab, Gitea or Forgejo: Corral reads the forge with its own client (the token of
Corral : Forge), the plugin sees names, dates and the values of variables only.

## One line per key

A key used to have a line per copy, and its place had to be guessed. It now has **one line**, with its destination and a
column per place:

| Goes to | When | On GitHub | On GitLab | On Gitea, Forgejo |
|---|---|---|---|---|
| **One value** | a job without an environment reads it (checks, installs) | Repository secrets and variables | scope `*` | the key under its name |
| **Organization** | you chose it: one value for the repositories that share a key | Organization secrets and variables, for the repositories chosen (a public repository, or a paid plan) | variables of the group | secrets and variables of the organization |
| **One per environment** | only the deliveries read it | Environments `staging`, `production` | scope `staging`, `production` | `KEY__STAGING`, `KEY__PRODUCTION` |
| **Both** | the checks and the deliveries read it, and the values differ | both | does not apply | both |
| **To choose** | one place, and the vault has several values for it | nothing is sent there before the choice | does not apply | same |
| **Not in the vault** | a pipeline reads it, the vault does not have it | | | |
| **Set on the forge** | `CORRAL_RUNS_ON` and the like, on purpose | | | |
| **Nowhere** | on the forge, sent by nothing | | | |

- The place comes from **who reads the key**, not from its values: it does not move when a value changes. GitLab cannot
  tell who reads a variable: there, the same value everywhere goes to `*`, two values to two scopes.
- **Choose the value**, **Change its place**: your choice comes first. It is kept in `corral.vault-places.json` (names, no
  value), for the whole team, and Publish follows it.
- **Put in its place** publishes the key where it belongs, in each environment. Corral then offers to remove the copies
  left behind, only when every place has its value and no job can miss the copy.
- **Every copy** is the former table, one line per secret or variable of the forge.

- **The environments** are those of the vault (`CORRAL_ENVIRONMENTS` in `corral.env`: `dev, qa, staging, eu=production-eu,
  prod`), a column each up to four; past four, one column counts them and names those with something to see.
- **The organization** has its column as soon as it can hold a key. Chosen while the plan of GitHub does not allow it (a
  private repository on the free plan), the key stays at the repository, the line says why, and it moves by itself at the
  first Publish after the plan changes. A copy left at the repository would hide the value of the organization: it is an
  *extra copy*, to delete.
- On GitLab a script reads a variable without declaring it: a key that looks unknown there says so, check before deleting it.

The line per key needs a Corral more recent than 4.1.2; an older one shows every copy.

## Every copy

| State | Meaning |
|---|---|
| missing on the forge | the vault has the key and Publish would send it there; the forge does not have it |
| not at its level | published, but at the repository level instead of the environment (or the reverse) |
| different value | a variable whose value on the forge is not the one of the vault |
| not in the vault | read by the workflows (`vars.X`, `secrets.X`), absent from the vault: on the forge only, or nowhere |
| duplicate | a second copy of a key the vault puts elsewhere, with whether it is read (below) |
| unused environment | in a deployment environment no workflow of the repository runs in (read in `.github/workflows`, `.gitea/workflows`, `.forgejo/workflows`, `.gitlab-ci.yml`) |
| not read by the pipelines | no workflow names it, but the vault has it, or the project does: the code may use it; the line says where |
| read by the pipeline | read by the workflows and set on the forge itself, not in the vault (`CORRAL_RUNS_ON`, written by the *runners* plugin): kept, never offered for deletion |
| to choose: two values | the repository holds one value, the vault has several: choose which |
| extra on the forge | known neither to the vault nor to the workflows |
| older than N days | published more than `DRIFT_STALE_DAYS` days ago (corral.env, default 180) |

Each environment is read for itself: the copy of `production` is never offered to `staging` of the vault, and an environment
no pipeline runs in asks for nothing (2.6.1).

Every key of the repository, its environments and Dependabot has a line. Before 2.4, a key the vault knows but no
workflow reads was left out without a word, and `CORRAL_RUNS_ON` was called extra.

A key no pipeline reads is not useless: the code may use it. The column **In the code** says where, once you ask: the
magnifier of a line, **Search the selection in the code**, or **Search everything in the code**. Nothing is searched when
the screen opens, and the forge is not read again after a search. A key is searched in the repository that holds it, never
in the others (`corral.code.usage(keys, { repos })`, `git grep`): the ways of reading an environment in each language
(`process.env.X`, `Deno.env.get("X")`, `os.getenv`, `${X}` in a compose file, `env(X)` in `config.toml`…), names built
from a written start (`VITE_${name}`), then the name anywhere, settings and example files, templates of pipelines, tests,
documents. The answer is kept with its date.

The cleaning searches again just before it deletes. Such a key goes without another question only when its repository does
not use it, the vault keeps its value, and the code reads no name it builds (`env[name]`). Otherwise the reason is given
and you decide. A workflow can take keys without naming them too
(`secrets: inherit`, `toJSON(secrets)`): the line says it. With a Corral older than the search, the files that say what a
project needs (`ENVIRONMENT.md`, `.env.example`, `supabase/config.toml`…) are read instead, and nothing is a candidate.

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
  the vault does not have). **Delete the selection** takes the ticked copies: what nothing reads goes after
  the confirmation of Corral, naming each key; what has a reason to stay (used by the code, only copy of a value) is named
  with it, and goes only on a second yes. The organization level is never deleted from here.

- **Where**: Vault screen, next to Publish (the repository shown); Home (the last repository shown, or one to choose).
- **Permissions**: forge (names of the CI keys, deleting, through Corral), files (the workflows, for the environments
  they run in), vault (where Publish sends each key and the comparison of variables, names only), corral (Publish).
- **Values**: a forge never gives back the value of a secret, so secrets are compared by name and date; variables are
  compared with the vault by Corral, and no value of the vault reaches the plugin.

## Read at a glance

The table fits the width of the window, whatever it is: the key and its kind, where it stands (repository, `staging`,
`production`), the forge with the reason and the date, the vault, the code. The keys are in alphabetical order, so the
environments of one key stand together. In a narrow window every row
becomes a card. It needs the Corral that came with this version of the plugin; an older one keeps the former columns.

## Filter and select

Use the State, Kind, Level or Vault environment filters plus search. Tick individual rows or select
the filtered results, then use **Delete the selection**, **Publish selection**, or **Copy / declare selection**.
The delete operation reads the forge and the code again, says which keys have nothing to delete, and keeps
organization-level entries, copies still in service and everything when the forge was not read completely. It never silently falls back to all rows. Publication groups selected filled keys
by vault environment; Corral reviews each batch. Copying reads available variable values; secrets
are declared to fill, because a forge never returns them. Existing vault values remain intact. Filter-scoped
selection (hidden picks automatically discarded) needs the updated Corral table renderer; with older Corral,
clear previous selections before changing filters. Deletions go 200 at a time; 500 vault entries per batch.

## Read once

What was read of a repository is kept ten minutes, for the last twelve opened. Coming back to one, changing the form of the
table or searching the code reads nothing again. It is compared again when the vault, the pipelines or the environments
moved, or after an action from here; the forge itself is asked only for what changed. A key changed on the forge itself, or
a value changed elsewhere in the vault, is seen with **Read again** or after ten minutes; the header says when it was read.
Out of reach, the forge leaves the last table known, without the actions that change something.

A forge can still list, for a moment, what was just deleted: such a line does not come back, unless the key is written again.
