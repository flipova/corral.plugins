[![Translate](https://img.shields.io/badge/translate-this_page-555?style=flat-square&logo=googletranslate&logoColor=white)](https://translate.google.com/translate?sl=auto&u=https%3A%2F%2Fgithub.com%2Fflipova%2Fcorral.plugins%2Fblob%2Fmain%2Fplugins%2Forganization-studio%2FREADME.md)

# Organization Studio

Open from Home, Repositories or Repository tools. Select an ecosystem namespace or a repository on another configured forge; select up to eight repositories in the same namespace for a bounded snapshot. View visible members, teams (GitHub/Gitea/Forgejo) or subgroups (GitLab), and open work: authored pull/merge requests, assigned issues/reviews and requested reviewers where returned by the forge. Click a member to filter current work. Counts reflect visible open work, not productivity, working hours or all historical activity. Partial scans are explicit; failed or limited reads cannot prove zero activity.

Use the active Work Accounts profile, or the main Corral credential. Requests go through Corral's rate-aware forge client; the snapshot is cached in memory per identity for a minute, explicit Refresh revalidates. Membership management (with provider permissions and explicit confirmation): GitHub organization/member and team membership; GitLab direct group membership by numeric user ID; Gitea/Forgejo organization removal and existing-team membership. GitLab inherited membership cannot be changed in the child group; use the relevant parent namespace. Team creation, SSO enforcement and rights changes unsupported by a given forge stay in its administration UI.

Requires Corral 3.2.16 or later and the organization API. No credentials are returned to the plugin. Only organizational work visible to the authenticated user is displayed.
