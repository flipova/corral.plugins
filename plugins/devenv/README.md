# Work environments

A built-in Corral plugin: what a kind of project needs on this computer, checked and installed in (almost) one click.

| Command | What it does |
|---|---|
| Check an environment | each tool: installed or not, its version, the latest one (endoflife.date), how to install it here |
| Set up an environment | installs what is missing: the commands are shown, confirmed, then typed in a VS Code terminal you can follow |
| Detect the kinds of project of the fleet | reads the files of each cloned repository |
| Kinds of project supported | and their tools |

Kinds of project: Web and Node.js, React Native, Expo, Python, Java, Android, C and C++, Go, Rust, .NET, PHP, Ruby, Flutter, containers, Deno, Bun, Swift. The system is detected (Windows with winget, macOS with Homebrew, Linux with apt, dnf or pacman); a tool that has no command for it gives the page where to get it (Xcode, Android Studio on Linux…).

To add a kind of project or a tool, edit `stacks.json` and `tools.json` (in a copy of this plugin in your starter folder: `plugins/devenv/`, which replaces the built-in one).
