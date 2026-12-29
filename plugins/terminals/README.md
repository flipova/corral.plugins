# terminals

The terminals open in VS Code, a tab each, on the phone linked to the computer (Corral, screen **Phone**) or on the computer itself.

- **Read**: what each terminal writes comes as it is written. The dot of a tab says that a program runs (blue) or ended with an error (red).
- **Type**: a line, then Enter. The up arrow brings back the lines typed here. While a program runs, the line answers it, and its keys show: Ctrl+C, arrows, Enter, Tab, Escape.
- **New**: a terminal in the workspace or in a repository. **Close it**: ends the terminal and what runs in it, after a confirmation.
- **Screen**: copies what the terminal shows now. The terminal comes to the front on the computer; the text of the clipboard is put back after (an image in the clipboard is lost).

## From a phone

The first time, VS Code asks **on the computer** whether this phone may use the terminals: it could then run any command, as you. Do it while you are next to it: open the plugin on the phone, and answer in VS Code. The agreement stays until the phone is removed, or until **Phones** withdraws it (on the computer).

VS Code must be open on the computer. With the computer off, nothing is typed later.

## What VS Code gives

- The output comes from the shell integration of VS Code (PowerShell, bash, zsh, fish), VS Code 1.93 or later, from the moment the plugin is enabled. For what was there before, and for `cmd.exe`, use **Screen**.
- A full-screen program (vim, htop) shows as one line; **Screen** gives its state.
- Nothing is recorded while the plugin is disabled, and nothing goes to the disk: the last 200 000 characters of each terminal, in memory.

- **Where**: Home, quick actions.
- **Permissions**: terminals. **Needs**: Corral 4.2.
