[![Translate](https://img.shields.io/badge/translate-this_page-555?style=flat-square&logo=googletranslate&logoColor=white)](https://translate.google.com/translate?sl=auto&u=https%3A%2F%2Fgithub.com%2Fflipova%2Fcorral.plugins%2Fblob%2Fmain%2FCONTRIBUTING.md)

# Contributing

Thank you for proposing a plugin or a fix. Everything goes through a pull request: `main` is protected, one approval is needed before merging (as for foundation).

## Proposing

1. Fork the repository (or create a branch if you have write access).
2. `npm run new` for a new plugin, or change an existing plugin **and raise its version** in `corral-plugin.json` (fix: patch, addition: minor, incompatible change: major).
3. `npm run check` must pass: it is what the CI checks.
4. `npm run contribute -- <id>` creates the branch, writes `catalog.json` and `README.md` again, commits, pushes and opens the pull request. You can also do it by hand; never edit `README.md` or `catalog.json` directly (`npm run sync` writes them).

## What the review checks

- **Permissions**: each one is justified by what the plugin does; nothing more.
- **Data**: no secret in the code, the logs or the results. A secret goes to a program through the standard input (`corral.exec(program, args, { input })`), never as an argument.
- **Irreversible actions** (delete, publish, push, write on the forge): confirmed first, with what will happen and how many.
- **Failures**: a missing service or an error gives a clear message, without blocking Corral.
- **Texts**: in English in the manifest and the code, in French in `l10n.fr`; short sentences, no jargon.
- **Tests**: the main command has a test with `tools/fake-corral.cjs`.
- **README of the plugin**: what it does, what it needs (CLI, account, token), where it appears.

## After the merge

The plugin is published: Corral offers it at the next update of the library (Plugins screen > Update the library). A new version of an enabled plugin asks its users for the approval again.

## For maintainers

The protection of `main` (pull request required, one approval, conversations resolved, no deletion or force push; the administrators of the organization can bypass it) is described in [.github/rulesets/branch-protection.json](.github/rulesets/branch-protection.json), the same as for foundation. To apply it: Settings > Rules > Rulesets > New ruleset > Import a ruleset, then this file.
