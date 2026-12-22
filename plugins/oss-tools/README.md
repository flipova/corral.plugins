# Open source tools

Reads the open source tools of the team for the repositories of the fleet:

| Tool | What is read | Settings |
|---|---|---|
| GlitchTip or Sentry | unresolved issues of the project, and `release` declares a version | address, organization slug, project slug (`{repo}`), auth token |
| Uptime Kuma | monitors of a status page whose name contains the repository, up or down, uptime over 24 h | address, status page slug (no token: the page is public) |
| SonarQube | quality gate, bugs, vulnerabilities, smells, coverage | address, project key (`{repo}`), user token |
| Woodpecker CI | last pipeline of the repository | address, owner, personal token |

Buttons: Repository tools (one repository), Repositories menu (the selected ones), Versions (declare the release). Tokens stay in the secret storage of VS Code; a tool that does not answer is shown on its row and never stops the others.
