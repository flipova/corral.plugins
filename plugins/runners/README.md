# runners

Where the pipelines run: GitHub's machines (minutes counted for private repositories) or your own (free).

| Command | What it does |
|---|---|
| CI runners | opens at once: the repositories are read from the forge once, then kept (Read the repositories again when something changed elsewhere); the switch for the organization and the repositories that set their own, the runners of the organization (online, busy, offline), and whether this computer has Docker |
| Switch the runners | `local` (your runners labelled `corral`), `hosted` (GitHub machines) or `inherit` (setting removed: GitHub machines by default), for the private repositories (the default button), all of them, a selection of the table, or one repository (its own buttons on its line, or from its pipelines screen) |
| Authorize the GitHub CLI | one click: a terminal runs `gh auth refresh -s admin:org`, you paste the code in the browser |
| Install Docker | one click: Docker for this system (winget on Windows, Homebrew on macOS, the official script of Docker on Linux, with the service and the group of the user) |
| Install a runner here | on Linux, downloads the official runner of the latest `actions/runner` release, checks its SHA-256, registers it for the organization with the labels `corral` and `linux`, and starts it in a floating window; on **Windows and macOS**, the same runner in a **Linux container of Docker** (the pipelines are written for Linux: bash, apt, Linux images), with its own Docker daemon and its images kept in a volume, restarted by Docker with the computer |
| Tools of the runner | what the image of the Linux runner carries: always git, curl, jq, Node.js LTS (npm, npx, corepack), the GitHub CLI, Python 3, Docker, zstd and the build tools; plus the toolchains you add (Java, Go, Rust, .NET, Deno, Bun, PHP, Ruby, C/C++, the system libraries of Playwright), those the fleet needs being suggested (go.mod, Cargo.toml, pom.xml…), and any apt package; Rebuild applies them, registration and images kept |
| Jobs side by side | the container runs several runners (3 by default, up to 8) sharing one Docker daemon and its images: the jobs of a pipeline (integrity, verify, security, deliver, summary) and of several repositories no longer wait in turn; Update applies a change |
| Runner group | when public repositories are set to your runners and the default group does not allow them, their jobs stay queued: Allow lets it take them |
| Name | the runner of this computer gets a name drawn once and kept (`corral-runner-1a2b3c`), never the name of the computer; an install replaces and removes the older runner containers of this computer (container, volume, registration) |
| Update, Stop, Remove (on the line of a container runner) | rebuild and restart it (registration and images kept), stop it, or remove it with its volume and its registration; a container not registered is listed too |
| Start / Logs (on the line of a runner of this computer) | starts it in a floating window: its log shows each job it receives, its steps and its result, while a release runs; closing the window stops it |

- **Linux only**: the switch asks for `["self-hosted","linux","corral"]`, so a Windows or macOS runner never takes a job of these pipelines; the status offers to remove one, and to update an older setting.
- **The switch** is the variable `CORRAL_RUNS_ON` of each repository: the pipelines Corral generates read it, so nothing is regenerated. A variable of the organization would not reach private repositories on the free plan of GitHub, so each repository carries its own.
- **Public repositories** can run on your runners too (asked first: their minutes are free on GitHub machines). A **pull request from a fork** always runs on GitHub machines, whatever the switch: the code of a stranger never reaches your computer.
- **When no runner is online**, the jobs wait: the status says so and offers to switch back.
- **Docker** on the runner is needed by the jobs that run in an image and by the local Supabase of the backend.
- **Permissions**: process (gh, docker, the runner), network (the release of the runner), files (the runners installed in the workspace, under .runners).
- **Needs**: the GitHub CLI signed in with an account that administers the organization; the status offers Authorize when the admin:org scope is missing, and Install Docker when Docker is.
