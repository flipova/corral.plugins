# release-flow

Whatever the forge of the fleet (GitHub, GitLab, Gitea, Forgejo): the keys, the pipelines and their runs go through
Corral's forge client (permission forge), never through a command-line tool of one forge.

The releases of the ecosystem as a flow, in the order of `repos.deps.txt` (see `corral ecosystem`).

- **One click** (Release the ecosystem, or Release on a repository): the variables and secrets of every repository to
  release are checked for the environment of the channel. What the vault holds and the forge lacks is sent to it by
  the flow itself, through Corral (GitHub, GitLab, Gitea or Forgejo; one confirmation, the values go from the vault to
  the forge without reaching the plugin). What the vault lacks and a
  pipeline needs is asked in one form (a field per key, a password field for a secret, empty to release without it):
  written into the vault, sent to the forge, then the release. Nothing to ask: the release starts at once.
- **Several at once**: each repository starts as soon as the repositories it needs are delivered (not wave after wave);
  a failure stops only what needs it, the others go on, and Resume takes them up again.
- **Local runners**: when the pipelines go to self-hosted runners (CORRAL_RUNS_ON) and none is online, the runner
  containers of this computer (installed by the Runners plugin) are started, each taking several jobs side by side.
- **Opens at once**: no dialog first (the channel and the kind of version are chosen in the flow). What each
  repository would release is read eight at a time and kept ten minutes: reopening the flow or changing its channel
  answers at once, Refresh reads everything again. A tag that only the clone holds (never pushed) is not counted.
- **Runner**: when CORRAL_RUNS_ON sends the pipelines to a self-hosted runner, the flow says it if none is online
  (or all are busy) before anything waits in the queue, again right after a dispatch, with a button to the Runners
  plugin (start one, or send the pipelines back to the machines of the forge).
- **Flow**: a start, one column per wave, a wire per dependency that matters, an end. Each repository shows its last
  version, the commits since and the advised next version, or "nothing new". A node opens its repository on the forge
  and can be released alone.
- **Channel and version**: the channel (latest, rc, beta, alpha) and the kind of version (advised per repository from
  its commits, patch, minor, major, next), as in the releases of Corral; each node shows the version the pipeline will
  compute. A repository released alone can also take an exact version.
- **From the pre-releases to the stable versions**: on a later channel than the last version of a repository (rc, then
  latest), that version is promoted, even with no commit since, and keeps its number: 1.5.0-rc.1 gives 1.5.0. The whole flow
  runs again in the same order, this time towards production. Once every pre-release is out, **Release the stable versions**
  does it in one click. The pipeline builds the default branch: commits merged since the pre-release go too, and the card
  counts them. On its own channel a pre-release goes on (rc.1, rc.2) when something changed.
- Arrows run in the direction of the flow: from a repository to the ones that need it.
- **Release the ecosystem**: wave by wave, the pipeline of each repository (`release.yml`) is dispatched with its
  chosen kind of version and channel; the flow waits until every run of the wave is finished and the run on the new
  tag has delivered, then starts the next wave. A failed pipeline stops the flow. Progress is kept: a run cut short
  resumes where it stopped (Resume the run), or starts again after Forget the run.

- **Followed live on the graph** (Corral with `graph-live`): each card says where its release stands, read from the forge
  every few seconds: in the queue, running and for how long, to approve, failed, and a **green check** once delivered. The
  run goes on by itself while the view is open; closed and opened again, the view reads the forge again, never an old look.
  An older Corral shows the same states at each Resume or Refresh.
- **An approval is said**: a pipeline that waits for a reviewer of its environment (GitHub: *Review deployments*) stops
  everything that needs it; the flow names it, with the way to its run. Approving stays on the forge.
- **Resume does not burn a version**: a delivery that failed on its tag has its failed jobs run again, unless there are
  commits since; a delivery run again by hand on the forge and that passed counts. A pipeline that ends without a new version,
  or that never starts, is said to have failed instead of being waited for without end.

- **Pull requests in order**: the open pull requests of the ecosystem by wave, their checks, and what each one waits
  for. **Merge the selection in order** merges each one after those of the repositories it needs; one that is red only
  because of them is run again once they are merged, and one that stays red is left open with what needs it. A draft or
  a pull request from a fork is never merged. Merged with a merge commit, never squashed: the commits of the branch stay
  in the default branch, so a lock file of another repository that names one still finds it once the branch is deleted.

- **Review before a release**: the keys the pipelines read in the environment of the channel (from the `environments:` map
  of `ci/ci.yml`: latest → production, the pre-releases → staging). It is the reading of *Vault and forge*
  (`corral.forge.check`: the template, the vault and the forge compared by Corral), so both always agree: a key kept in the
  vault only is not listed, one that can stay empty (`optional` in the template) does not block, and each value is asked in
  the environment it is taken from. A gap has its own action: **Fill**, **Publish** (that key alone), or **Vault and forge**
  for the rest. A shared key is asked once. A template that gives no place yet: what the pipelines read decides.
- **A vault that stays closed stops the release**: its passphrase is waited for; without it, nothing is checked nor released,
  and no key is said to be missing. A forge that does not answer within a minute is said, and its keys are not guessed.
- **Going on anyway**: with keys still missing, the release starts only if you choose it. A node of the flow also opens its
  review alone (Variables and secrets).
- **Stripe**: a repository with `supabase/stripe/catalog.csv` (the prices, in dollars and euros, that Stripe will
  hold; the database then copies Stripe) shows it in its review, with **What Stripe lacks** and
  **Inject into Stripe** (`scripts/stripe-sync.mjs` in a terminal, with the vault of the environment). The pipeline
  of the backend injects it on delivery too.

Names and states only: no value of the vault ever reaches the plugin.

Needs: `gh` signed in, the repositories cloned, a `release.yml` generated by Corral (its `workflow_dispatch` takes
`release` and `channel`). Permissions: process (git, gh), files (the map of the ecosystem, `ci/ci.yml`, the Stripe catalogue), vault
(names and states, fill), corral (publish, vault run).
