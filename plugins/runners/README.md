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
| Runners on this computer | how many runners this computer has (1 to 16), so as many jobs at the same time; applied at once: the missing ones are added without touching those that work, the ones too many are removed when idle. The number recommended is written beside the choice, and is the default |
| Runner group | when public repositories are set to your runners and the default group does not allow them, their jobs stay queued: Allow lets it take them |
| Name | the runner of this computer gets a name drawn once and kept (`corral-runner-1a2b3c`), never the name of the computer; an install replaces and removes the older runner containers of this computer (container, volume, registration) |
| Update, Stop, Remove (on the line of a container runner) | Update rebuilds and restarts the runners of this computer (registrations and images kept; one that has a job is left alone), Stop stops one, Remove removes one with its volume and its registration; a container not registered is listed too |
| Start / Logs (on the line of a runner of this computer) | starts it in a floating window: its log shows each job it receives, its steps and its result, while a release runs; closing the window stops it |

- **Several runners**: each is a container with its own Docker daemon, so two jobs that start a local Supabase never meet on a port or a container name (an older container with several runners inside shared one: the status offers Update). In return each keeps its own images: count several GB of disk per runner, and a slower first job.
- **The recommendation** reads what Docker has (`docker info`): about 2 processors and 2.5 GB per runner, 1.5 GB kept for the computer, the scarcer of the two decides. It is a starting point for jobs of this kind, not a measure: 4 processors and 8 GB give 2, 8 and 16 GB give 4. On Windows and macOS this is the share of the virtual machine of Docker: give it more memory (Docker Desktop, or `.wslconfig` for WSL 2) to have more runners.
- **Several computers**: open this screen on each one and Install a runner here. Every runner carries the same labels, and GitHub gives each waiting job to the first one free, wherever it is.
- **After a restart of the computer**: the Docker daemon inside each runner starts again by itself, whatever the shutdown left behind, and again if it stops; a runner whose Docker cannot start takes no job. The status names a runner whose Docker does not answer. It applies to the runners created or updated from version 1.12.1: Update them once.
- **Linux only**: the switch asks for `["self-hosted","linux","corral"]`, so a Windows or macOS runner never takes a job of these pipelines; the status offers to remove one, and to update an older setting.
- **The starter repository** (the one of `repos.txt`) is in the list too, first: it has a pipeline like the others.
- **Refused by GitHub**: when GitHub does not start the jobs of a private repository (account payment, spending limit), the status says so and one click runs it on your runners and starts the refused pipeline again. Your own runners use no minutes.
- **The switch** is the variable `CORRAL_RUNS_ON` of each repository: the pipelines Corral generates read it, so nothing is regenerated. A variable of the organization would not reach private repositories on the free plan of GitHub, so each repository carries its own.
- **Public repositories** can run on your runners too (asked first: their minutes are free on GitHub machines). A **pull request from a fork** always runs on GitHub machines, whatever the switch: the code of a stranger never reaches your computer.
- **When no runner is online**, the jobs wait: the status says so and offers to switch back.
- **Docker** on the runner is needed by the jobs that run in an image and by the local Supabase of the backend.
- **Permissions**: process (gh, docker, the runner), network (the release of the runner), files (the runners installed in the workspace, under .runners).
- **Needs**: the GitHub CLI signed in with an account that administers the organization; the status offers Authorize when the admin:org scope is missing, and Install Docker when Docker is.

The runners of a computer share a Docker volume (`corral-ci-environments`): the environments kept by `ci/lib/node-install` and the npm cache. What one runner installed, another puts back. It applies to the runners created from version 1.12; an older one keeps its environments in its own volume until it is removed and added again.
