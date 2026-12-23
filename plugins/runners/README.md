# runners

Where the pipelines run: GitHub's machines (minutes counted for private repositories) or your own (free).

| Command | What it does |
|---|---|
| CI runners | the switch for the organization and the repositories that set their own, the runners of the organization (online, busy, offline), and whether this computer has Docker |
| Switch the runners | `local` (your runners labelled `corral`), `hosted` (GitHub) or `inherit` (a repository follows the organization) |
| Authorize the GitHub CLI | one click: a terminal runs `gh auth refresh -s admin:org`, you paste the code in the browser |
| Install Docker | one click: Docker for this system (winget on Windows, Homebrew on macOS, the official script of Docker on Linux, with the service and the group of the user) |
| Install a runner here | downloads the official runner of the latest `actions/runner` release, checks its SHA-256, registers it for the organization with the label `corral`, and starts it (as a service on Linux and macOS) |

- **The switch** is the variable `CORRAL_RUNS_ON`: the pipelines Corral generates read it (`runs-on: fromJSON(vars.CORRAL_RUNS_ON || '"ubuntu-latest"')`), so nothing is regenerated. For the organization, it is written on **each private repository** of the fleet: on the free plan of GitHub, a variable of the organization does not reach private repositories. A repository set by hand to GitHub machines is left as it is.
- **Public repositories** stay on GitHub machines: their minutes are free, and a pull request from a fork must never run on your machine.
- **When no runner is online**, the jobs wait: the status says so and offers to switch back.
- **Docker** on the runner is needed by the jobs that run in an image and by the local Supabase of the backend.
- **Permissions**: process (gh, docker, the runner), network (the release of the runner).
- **Needs**: the GitHub CLI signed in with an account that administers the organization; the status offers Authorize when the admin:org scope is missing, and Install Docker when Docker is.
