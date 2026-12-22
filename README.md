# games-ops

Public GitHub Actions for scheduled operations shared by WinPlayBox games.

## Data policy

Live player and leaderboard data stays in Firestore and is written by each game's Cloudflare Worker. This public repository, its workflow logs, step summaries, and artifacts must never contain player data. Backups are encrypted with age and pushed to the private `winplaybox-yt-playables/games-backups` repository; no Actions workflows run there.

## Add a game

1. Add `games/<id>.json` using the schema in `schema/game.schema.json`.
2. In the game repository, implement `tool/ops/emit_catalogue.sh` if catalogue seeding is enabled. It must emit NDJSON records shaped as `{"id":"...","fields":{...Firestore REST fields}}` to stdout, with no secrets or player data.
3. Add the secrets listed below for the game's `secretPrefix`. The game checkout uses HTTPS when its repository is public and the deploy-key secret is empty.
4. Open a pull request and ensure the registry validator and Node tests pass.

## Secrets

| Secret | Purpose |
|---|---|
| `<PREFIX>_FIRESTORE_SA_JSON` | Service account JSON for the game's Firestore operations. Grant only the permissions needed for enabled jobs; restore apply requires write access. |
| `<PREFIX>_REPO_DEPLOY_KEY` | Read-only deploy key for a private game repository. Not needed for public repositories. |
| `BACKUPS_DEPLOY_KEY` | Write deploy key for the private `games-backups` repository. |
| `BACKUP_AGE_IDENTITY` | Private age identity used only to decrypt a backup during restore. |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account identifier for quota checks. |
| `CLOUDFLARE_API_TOKEN` | Cloudflare Account Analytics read-only token for quota checks. |

Configure secrets in GitHub; never commit them or print them in logs.

## Restore runbook

1. Open **Actions → Restore Firestore → Run workflow** on `main`.
2. Select a game and backup date (`YYYY-MM-DD`). Optionally choose collections and a destination collection prefix such as `drill_`.
3. Leave **apply** unchecked first. Review the count-only dry-run summary.
4. For an approved restore, rerun with **apply** checked and an appropriately scoped `<PREFIX>_FIRESTORE_SA_JSON`. The workflow decrypts in a mode-600 temporary file and deletes it after use.
5. Confirm only the reported document counts; never copy backup contents into this repository, logs, summaries, or artifacts.
