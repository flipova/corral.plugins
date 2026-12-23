# Contribuer

Merci de proposer un plugin ou une correction. Tout passe par une pull request : `main` est protégée, une approbation est nécessaire avant la fusion (comme pour foundation).

## Proposer

1. Forkez le dépôt (ou créez une branche si vous avez le droit d'écriture).
2. `npm run new` pour un nouveau plugin, ou modifiez un plugin existant **et montez sa version** dans `corral-plugin.json` (correction : patch, ajout : mineure, changement incompatible : majeure).
3. `npm run check` doit passer : c'est ce que vérifie la CI.
4. `npm run contribute -- <id>` crée la branche, régénère `catalog.json` et `README.md`, commite, pousse et ouvre la pull request. Vous pouvez aussi le faire à la main ; ne modifiez jamais `README.md` ni `catalog.json` directement (`npm run sync` les écrit).

## Ce que la relecture vérifie

- **Permissions** : chacune est justifiée par ce que fait le plugin ; rien de plus.
- **Données** : aucun secret dans le code, les journaux ou les résultats. Un secret passe à un programme par l'entrée standard (`corral.exec(program, args, { input })`), jamais en argument.
- **Actions sans retour** (supprimer, publier, pousser, écrire sur la forge) : confirmées avant, avec ce qui va se passer et combien.
- **Échecs** : un service absent ou une erreur donne un message clair, sans bloquer Corral.
- **Textes** : en anglais dans le manifeste et le code, en français dans `l10n.fr` ; phrases courtes, sans jargon.
- **Tests** : la commande principale a un test avec `tools/fake-corral.cjs`.
- **README du plugin** : ce qu'il fait, ce qu'il demande (CLI, compte, jeton), où il apparaît.

## Après la fusion

Le plugin est publié : Corral le propose à la prochaine mise à jour de la bibliothèque (écran Plugins > Mettre à jour la bibliothèque). Une nouvelle version d'un plugin déjà activé redemande l'approbation à ses utilisateurs.

## Pour les mainteneurs

La protection de `main` (pull request obligatoire, une approbation, conversations résolues, ni suppression ni force-push ; les administrateurs de l'organisation peuvent passer outre) est décrite dans [.github/rulesets/branch-protection.json](.github/rulesets/branch-protection.json), la même que celle de foundation. Pour l'appliquer : Settings > Rules > Rulesets > New ruleset > Import a ruleset, puis ce fichier.
