# Putting FPL Predictor online

The hosted site is free to run. It uses two free services:

- **GitHub** stores the code and runs a job every 3 hours that downloads the latest FPL data and publishes the site.
- **Cloudflare Pages** serves the site worldwide, at an address like `https://fpl-predictor.pages.dev`,
  and runs one tiny function for team import.

You need about 20 minutes and no programming. Nothing has to be installed except (optionally) GitHub Desktop.

## How it works

```
every 3 hours (GitHub Actions)
  build-data.ps1  ──►  downloads FPL data + bookmaker odds, trims it to what the app uses
                  ──►  publishes web/ to Cloudflare Pages

visitors
  browser  ──►  Cloudflare Pages: the app + data/fpl/*.json (the same files for everyone)
           ──►  fpl/entry/<id>/...  (only when importing a team: a small proxy to the FPL API)
```

Visitors never call the FPL API themselves, so the site stays fast and doesn't get blocked, however many people use it.
A first visit downloads about 1–1.5 MB (compressed) and takes 2–4 seconds. The browser caches it after that.

## One-time setup

### 1. Put the code on GitHub

1. Create a free account at github.com if you don't have one.
2. Create a new repository: **+** (top right) > **New repository**. Name it, for example, `fpl-predictor`.
   Public or private both work (public repositories get unlimited free Actions minutes; private ones get 2,000 minutes a month,
   and this uses roughly 600–1,000).
3. Upload the project:
   - **Easiest:** install GitHub Desktop (desktop.github.com), choose **File > Add local repository**, pick the
     `fpl-predictor` folder, choose to create a repository there, then **Publish repository**.
   - **Or in the browser:** on the new repository's page, choose **uploading an existing file** and drag in everything inside
     the `fpl-predictor` folder, including the `.github` and `functions` folders.

   The `.gitignore` file keeps the `cache` folder and the generated data out of the repository.

### 2. Get two values from Cloudflare

1. Create a free account at dash.cloudflare.com.
2. **Account ID:** on the dashboard home page, open the menu next to your account name and choose **Copy account ID**
   (it is also shown on the right of the Workers & Pages overview).
3. **API token:** go to **My Profile > API Tokens > Create Token > Create Custom Token**.
   - Name: `fpl-predictor deploy`
   - Permissions: **Account > Cloudflare Pages > Edit**
   - Account resources: your account

   Create it and copy the token. You won't be shown it again.

### 3. Give them to GitHub

In your repository: **Settings > Secrets and variables > Actions > New repository secret**. Add two secrets:

| Name | Value |
|---|---|
| `CLOUDFLARE_API_TOKEN` | the token from step 2 |
| `CLOUDFLARE_ACCOUNT_ID` | the account ID from step 2 |

Optional: to change the web address, add a **variable** (same page, **Variables** tab) named `PAGES_PROJECT`
with the name you want, e.g. `my-fpl-tips` for `https://my-fpl-tips.pages.dev`. If `fpl-predictor` is already taken
on Cloudflare, you'll need to do this.

### 4. Publish

Go to **Actions > Refresh data and deploy > Run workflow**. The first run takes about 3–5 minutes, mostly downloading
every player's history. When it's green, open Cloudflare's **Workers & Pages** page. The project is listed with its address.

From then on, the site updates itself every 3 hours and whenever you push a change.

### 5. Optional: your own domain

In Cloudflare: **Workers & Pages > your project > Custom domains > Set up a custom domain**.

## Running it

- **Change how often data refreshes:** edit the `cron` line in `.github/workflows/deploy.yml`.
  `'17 */3 * * *'` means every 3 hours. Cloudflare's free plan allows 500 deployments a month, so don't go below every 2 hours.
- **Refresh right now** (e.g. after a big injury announcement): Actions > Refresh data and deploy > Run workflow.
- **GitHub pauses scheduled jobs after 60 days without any commits.** It emails you first. Click the button in the email
  or on the Actions tab to switch it back on, or push any small change.
- **If a refresh fails** (for example, the FPL website is updating), the site keeps showing the last good data and the next
  run tries again. GitHub emails you about failed runs.
- **Check it's healthy:** the footer shows when the FPL data was last updated.

## Costs and limits (free plans)

- Cloudflare Pages: unlimited visitors and bandwidth; 500 deployments a month (this uses about 240).
- Cloudflare Functions (team import only): 100,000 requests a day.
- GitHub Actions: free for public repositories.

## Things to know before you share it

- **It's an unofficial fan site.** The footer already says it isn't affiliated with the Premier League or FPL.
  Don't add Premier League or club logos or photos, which are trademarked.
- **The FPL API is unofficial and undocumented.** It can change at the start of a season or block traffic it doesn't like.
  The site only calls it from GitHub every 3 hours, plus team imports through the proxy, which is about as gentle as it gets.
  If FPL ever blocks the proxy, team import stops working, but people can still pick their 15 players by hand.
- **Bookmaker odds** come from football-data.co.uk. **Past seasons** come from the vaastav/Fantasy-Premier-League archive on GitHub.
  Both are credited in the footer. Check their terms if you plan to run ads or charge money.
- **Privacy:** no accounts, cookies or tracking. A manager's team ID and squad are stored only in their own browser.
  Cloudflare keeps standard access logs. If you add analytics later, update the footer text.
- **Live scores lag** by up to 3 hours while games are being played, because the data is refreshed on a schedule.

## Testing the hosted version on your own computer

1. Run `build-data.ps1` (right-click > Run with PowerShell) to build the data files.
2. Start the app as usual (`Start FPL Predictor.bat`) and open `http://localhost:8765/?static=1`.
   It now reads the files from step 1, exactly like the hosted site.

Without `?static=1`, the local app keeps calling FPL live through `server.ps1`, as before.
