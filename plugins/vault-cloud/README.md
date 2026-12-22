# Vault to hosting platforms

Adds **Hosting platform…** next to Publish in the Vault screen. The values of one repository and one environment go to:

| Platform | How | Where they land |
|---|---|---|
| Supabase | Management API | secrets of the Edge Functions (names starting with SUPABASE_ are refused by Supabase) |
| Cloudflare Workers | API | secrets of the Worker |
| Cloudflare Pages | API | variables of production (prod) or preview (dev, staging) |
| Vercel | API | variables of production, preview or development |
| Netlify | API | variables of the site, context production, deploy-preview or dev |
| Render | API | variables of the service (applied at the next deploy) |
| Fly.io | GraphQL API | secrets of the app |
| Railway | GraphQL API | variables of the environment and service |
| Doppler | API | secrets of the config (dev, stg, prd) |
| Heroku | Platform API | config vars of the app |
| Expo (EAS) | EAS CLI (`eas env:push`), installed if missing | variables of production, preview or development |

Ids are asked once per platform and repository (`{repo}` and `{env}` are replaced); tokens stay in the secret storage of VS Code. Values leave the vault only after your agreement, each time. With Expo, the values go through a temporary `.env` file readable only by you, removed right after: they never go on a command line.
