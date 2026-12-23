# runners

Where the pipelines run: GitHub's machines (minutes counted for private repositories) or your own (free).

| Command | What it does |
|---|---|
| CI runners | the switch for the organization and the repositories that set their own, the runners of the organization (online, busy, offline), and whether this computer has Docker |
| Switch the runners | `local` (your runners labelled `corral`), `hosted` (GitHub) or `inherit` (a repository follows the organization) |
| Install a runner here | downloads the official runner of the latest `actions/runner` release, checks its SHA-256, registers it for the organization with the label `corral`, and starts it (as a service on Linux and macOS) |

- **The switch** is the variable `CORRAL_RUNS_ON`: the pipelines Corral generates read it (`runs-on: fromJSON(vars.CORRAL_RUNS_ON || '"ubuntu-latest"')`), so nothing is regenerated. On the organization it is visible to the **private** repositories only.
- **Public repositories** stay on GitHub machines: their minutes are free, and a pull request from a fork must never run on your machine.
- **When no runner is online**, the jobs wait: the status says so and offers to switch back.
- **Docker** on the runner is needed by the jobs that run in an image and by the local Supabase of the backend.
- **Permissions**: process (gh, docker, the runner), network (the release of the runner).
- **Needs**: `gh auth refresh -s admin:org` with an account that administers the organization.
