# Updating Freshbos

Freshbos ships as numbered releases (`v0.1.0`, `v0.2.0`, ...) on [GitHub Releases](https://github.com/wesbos/freshbos/releases). Each release lists what changed.

**How you'll know:** owners and admins see a banner in the app when a newer release is out. The Worker checks GitHub at most every 12 hours, sending only the app name. Set the `UPDATE_CHECK` variable to `off` to turn the check off. The running version is shown at the bottom of the sidebar and in `GET /api/health`.

**After v0.1.0, signing in moves to Better Auth** (it adds two-factor authentication and sign-in for MCP apps). Passwords keep working, but everyone is signed out once and signs in again. Personal access tokens and client portal sign-ins are unaffected.

**Database changes are automatic.** Migrations run inside the Durable Object the first time the new version starts. There is nothing to run by hand. To be safe, take a backup first (`pnpm run backup`, see [deploy-cloudflare.md](deploy-cloudflare.md#backups)).

## If you used the Deploy to Cloudflare button

Your copy of the repository has an **Update Freshbos** GitHub Action. Every Monday it brings in the latest release and opens a pull request. Merge it and Workers Builds deploys the update. Run it any time from **Actions → Update Freshbos → Run workflow**.

- If the Action can't open pull requests, it opens an issue with a link instead. To fix that, turn on **Settings → Actions → General → Allow GitHub Actions to create and approve pull requests**.
- If the update conflicts with changes you made, or changes GitHub workflow files, it opens an issue asking you to update by hand:

```sh
git clone <your copy> && cd <your copy>
npm run update:freshbos   # brings in the latest release as one commit; fix any conflicts it lists
git push                  # Workers Builds deploys it
```

## If you deployed with the CLI

```sh
git pull                  # or: npm run update:freshbos, for a copy without this repo's history
pnpm install
pnpm run deploy
```

`npm run update:freshbos` updates to the latest release. To follow every commit on `main` instead, run it with `FRESHBOS_UPSTREAM_BRANCH=main`.

## Moving from Wrangler to the cf CLI (one time)

Freshbos now uses the [`cf` CLI](https://developers.cloudflare.com/cf/) and `cloudflare.config.ts` instead of Wrangler and `wrangler.jsonc`. Your data, uploaded files and secrets stay where they are: `cf deploy` updates the same Worker, Durable Object and R2 bucket.

- **Your `wrangler.jsonc` differs from the original** (you renamed the Worker or the R2 bucket, removed the bucket, added `vars`, or the Deploy button wrote the names you picked into it): the update reports a conflict in `wrangler.jsonc`. Make the same changes in `cloudflare.config.ts`, above all the `FILES` bucket `name` and the Worker `name`. Otherwise the next deploy uses a new, empty bucket, and a CLI deploy also goes to a new Worker (Workers Builds always deploys to the Worker it's connected to). Then `git rm wrangler.jsonc` and commit.
- **The update lists no conflicting files** (it prints `patch does not apply`, or the Action's issue has an empty list): this happens in Deploy button copies whose `wrangler.jsonc` differs from the original, and the update brought in nothing. To apply it:
  1. Undo the attempt with `git reset --hard`, or with `git revert <commit>` if you already committed it.
  2. Keep a copy of your `wrangler.jsonc` (`cp wrangler.jsonc ../my-wrangler.jsonc`). Then put the original back and commit it. `<old>` is the first commit in the update's `Applying Freshbos changes <old>..<new>` line: `curl -fsSL https://github.com/wesbos/freshbos/raw/<old>/wrangler.jsonc -o wrangler.jsonc && git commit -am "Restore the original wrangler.jsonc"`.
  3. Run `npm run update:freshbos` again. It applies now.
  4. Copy your names from `../my-wrangler.jsonc` into `cloudflare.config.ts` as described above, then commit and push.
- **Deploy button copies:** this update changes GitHub workflow files, so the Update Freshbos Action asks you to update by hand once (see above). Workers Builds keeps the commands it was set up with. The build and deploy defaults (`npm run build`, `npm run deploy`) now run `cf`; the preview command for other branches (`npx wrangler preview` by default) doesn't, so change it to `npx cf previews deploy` under the Worker → **Settings → Build**. While you're there, set the build and deploy commands to `npx cf build` and `npx cf deploy --prebuilt`, as in a new copy, so deploys don't build twice.
- **CLI deploys:** `cf` has its own login. Run `pnpm exec cf auth login` once before `pnpm run deploy`.
- **pnpm:** Freshbos now uses pnpm instead of npm. [Install pnpm](https://pnpm.io/installation) (on Node 22 and 24, `corepack enable` does it), then run `pnpm install`. Workers Builds picks pnpm up from `pnpm-lock.yaml`.
- **Local development:** local data moves from `.wrangler/state/` to `.cloudflare/state/`. To keep it, run `mkdir -p .cloudflare && mv .wrangler/state .cloudflare/state` before the first `pnpm run dev`.
