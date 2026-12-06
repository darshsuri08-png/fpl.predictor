# FPL Predictor

Predicts Fantasy Premier League points for every player for the next 8 gameweeks, picks the best squad,
and advises on transfers for your own team. It uses live data from the official FPL API, so there's nothing to enter by hand.

## Run it

Double-click **`Start FPL Predictor.bat`**. It opens http://localhost:8765 in your browser.
Keep the black window open while you use the app, and close it to stop.

There's nothing to install: the server is a PowerShell script built into Windows, and the app runs in your browser.
The first launch downloads the season's match data (about 30 seconds). After that it loads from the local `cache` folder.

## Put it online

See **[DEPLOY.md](DEPLOY.md)**. In short:
- GitHub runs `build-data.ps1` every 3 hours to publish a trimmed snapshot of the FPL data.
- Cloudflare Pages serves the site plus the snapshot to everyone, for free.
- A small Cloudflare function handles team import, the only call that has to go to FPL live.

## Tabs

The app works on phones, tablets and desktops. On a phone the tabs sit in a bar at the bottom of the screen,
and player details open as a sheet from the bottom. The header shows the next deadline and has three buttons:
light/dark theme (it follows your device until you pick one), **Help** (getting started plus every term explained) and refresh.
Each tab has its own link (e.g. `#myteam`), so the browser's back button and bookmarks work.

Every tab opens with a short "what this page does" line. Click any player's name or card to see their predicted points,
where those points come from and their record.

- **Best team**: the highest-scoring £100m squad, starting XI and captain for any upcoming gameweek, with the top players
  by position alongside (below on phones). "1 week" is a one-week pick, like a Free Hit. "3 weeks" and "5 weeks" build a squad that holds up over several weeks.
- **My team**: enter your FPL team ID (the page shows where to find it) or pick your 15 players yourself.
  To pick players, type part of a name or club (accents don't matter, so "odegaard" works) and tap Add, or press Enter for the top match.
  Before you type, it suggests the best players for the positions you still need, and says why a player can't be added (position full, 3 from that club).
  Advice appears straight away and updates whenever you change the bank, free transfers or the number of weeks.
  The top of the page shows your team's predicted points for the next gameweek and the planning period, and the best captain.
  You get a plain verdict ("Save your free transfer" / "Make 1 transfer: X → Y") with buttons to **Accept** it (the transfer is
  applied to your team on this page, with Undo), **Suggest another** (steps through the other good moves) or **Reject** it.
  This app can't change your real FPL team, so make accepted transfers on the FPL site too.
  Below that: your line-up, captain and bench order, the options side by side with −4 hits counted, other good transfers,
  and whether a wildcard is worth it.
  Your team is saved in the browser for next time. "Change team" starts again.
- **Fixtures**: every match of the season (GW1–38), one line each, grouped by day. Played games show the result;
  upcoming ones show each team's chance of winning and the chance of a draw. Tap a match (or "Open all") to see:
  - expected goals and the most likely scores
  - clean sheet, over 2.5 and both-teams-to-score chances
  - likely scorers and the best FPL picks from each side (for the next 8 gameweeks, which is as far as player predictions go)

  Also on this tab: "Easiest fixtures by team", a fold-out grid of every team's next 6 games from the model's expected goals;
  the gameweek's best clean-sheet chances and highest-scoring games; and the model's track record on this season's results.
- **Players**: predicted points for every player, with filters and sorting. The table shows 25 at a time
  (Show more / Show all / Show fewer) and folds away with the arrow.
- **Injuries**: every flagged player (injured, doubtful, suspended) with the official news, chance of playing,
  when it was updated, and how available the model thinks they are for the next gameweeks.
  Flags on your own squad also appear at the top of the My team tab.
- **Accuracy**: a walk-forward backtest against what actually happened, compared with recent form and points per game.
  Results are shown as plain cards; the technical numbers are under "Technical details".

## Accuracy

Walk-forward test: for every gameweek, the model sees only what was known before that deadline
(including that week's prices and transfers), and its predictions are compared with what happened.

**This season (GW2–GW13 of 2026/27, about 5,000 predictions, never used for tuning):**

| | Before the Dec 2026 update | Now |
|---|---|---|
| Predictions within 2 pts (all players) | 71.5% | **74.0%** |
| Predictions within 2 pts (players who played) | 66.0% | **67.7%** |
| Picked the better of two players who played | 64.2% | **64.5%** |
| Average error (pts) | 1.69 | **1.65** |
| Rank correlation (per gameweek) | 0.552 | **0.569** |

The Accuracy tab's weekly check: the model's top 20 players averaged 5.0 points a week, against 4.0 for the 20 in the best recent form.
A fresh £100m model XI each week averaged 62.5 points, against 53.1 for the average FPL manager, and beat the average in 9 of 12 weeks.
That rough test uses no auto-subs and no injury news (FPL doesn't publish past injury flags).

**Past seasons (2023/24–2025/26, about 52,000 predictions):** 68.6% within 2 points for players who played,
the better of two players picked 65.8% of the time, rank correlation 0.617.

### What was tried, and what was kept

Past seasons come from the public gameweek archive at github.com/vaastav/Fantasy-Premier-League (saved in `web/data/hist`),
and bookmaker odds from football-data.co.uk (`web/data/odds`, plus live files through the local server).
Every idea was tuned on 2023/24–2025/26 and then checked on 2026/27.

| Idea | Result | Kept? |
|---|---|---|
| Players many managers are selling this week get their prediction cut | Biggest gain: error 1.675 → 1.646, ranking 0.558 → 0.568 | Yes |
| Minutes model reacts faster to the last game or two; a bit more weight on last season's minutes | Small gain on every measure, in all 4 seasons | Yes |
| Bookmaker odds blended 50/50 into each match's expected goals | Tiny gain. The model already predicts team goals about as well as the bookmakers. | Yes (also shown on Fixtures) |
| Re-tuning the other settings (team ratings, per-90 rates, history weight) | No measurable change, so the settings were already close to their best | No change |
| Penalty and set-piece takers | No gain (their xG and xA already include those chances) | Off |
| Full regression re-weighting each part of the prediction | Better on past seasons, worse on this season | No |

One caveat on the transfer signal: in the backtest it partly stands in for injury news that FPL doesn't keep.
In the live app, injury flags already handle that, so the signal is only used for players without a flag, and its real gain will be smaller.

`web/js/research.js` holds the test harness, if you want to re-run any of this from the browser console.

**Effect of the 5 previous seasons:**
- GW2–5: rank correlation rises from 0.519 to 0.529 and average error falls from 1.85 to 1.83.
- GW6 onwards: no change, because this season's data takes over.

A player's per-90 rates from past seasons added nothing measurable on their own, because FPL prices already encode a player's record. The useful parts are the team-strength and minutes estimates.

## How it works

See "How the predictions are made" on the Accuracy tab. In short: team attack and defence ratings from xG and goals,
per-90 player rates for xG, xA, bonus, saves, cards and defensive contributions, shrunk toward position and price averages,
a minutes model plus official injury flags and this week's transfers, Poisson clean-sheet and goals-conceded probabilities
(blended with bookmaker odds when available), and the official FPL scoring rules read from the game itself.

Hosting files:
- `build-data.ps1`: data snapshot for the hosted site.
- `.github/workflows/deploy.yml`: scheduled refresh and deploy.
- `functions/fpl/[[path]].js`: team-import proxy.
- `web/_headers`: caching and security headers.
- `web/manifest.webmanifest` and `web/icons/`: home-screen app.

Files: `server.ps1` (local server, FPL API and odds proxy), `web/js/model.js` (prediction model),
`web/js/stack.js` + `stack-weights.js` (transfer signal), `web/js/odds.js` (bookmaker odds),
`web/js/optimizer.js` (squad and transfer optimiser), `web/js/backtest.js` (accuracy test),
`web/js/hist.js` + `research.js` (past-season testing and tuning).
