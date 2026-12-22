<p align="center"><img src="logo.png" alt="snipeKOM" width="420"></p>

<p align="center"><b>Find the Strava running segments you can actually win.</b><br>
<a href="https://snipekom.com">snipekom.com</a></p>

---

You've run past dozens of Strava segments. Some of their KOMs and QOMs were set by elite runners and are out of reach. Others are soft, and you could take them on a good day. snipeKOM tells you which are which.

Connect your Strava account, pick a spot on the map and how far around it to look, and snipeKOM lists the nearby running segments **from easiest to hardest to win**. Each one shows the record time, your predicted time, and how much faster you'd need to go.

## How it works

1. **It learns your speed.** snipeKOM finds your best times from Strava (400 m up to 10K) and builds your personal pace curve. You can correct any PB it gets wrong, and it flags times that look like GPS glitches.
2. **It reads the hills.** A 400 m segment that climbs steadily is much harder than a flat one. snipeKOM uses each segment's real elevation profile, adding time for the uphills and taking a little off for the downhills.
3. **It ranks the segments.** Your predicted time is compared with the KOM (or QOM) time. Anything at or under 100% is a target you could take today.
4. **It shows you where they are.** Every segment is drawn on the map, coloured from "yes, today" through "a good day" and "needs training" to "long shot".

## Good to know

- **Which segments it finds.** Strava only lets small apps see segments on routes you've run (or starred). snipeKOM also shares segment *locations* anonymously between its users, so you may see nearby segments you haven't run yet, marked "Not run yet".
- **It can be slow the first time.** Strava limits how many requests an app can make every 15 minutes. A first search in a new area may pause for a few minutes. After that it's almost instant, because results are saved for a week.
- **Out of requests?** You can type your PBs in yourself and search segments snipeKOM has already seen, with no Strava requests at all.
- **Predictions are estimates.** They're based on your PBs and the terrain. Wind, crowds, a GPS hiccup or a slow traffic light aren't in the maths. Very short segments are marked "rough estimate".

## Privacy

snipeKOM is small, free and non-commercial: no ads, no analytics, no tracking.

- Your Strava data is used only to rank segments **for you**, and nobody else sees it.
- When you log out, close the tab, or are idle for 15 minutes, snipeKOM **disconnects from your Strava account and deletes your data**. Nothing is kept longer than 7 days in any case.
- Record holders' names are never shown, only their times.
- The only thing kept permanently is a count of how many people have used the site, stored as initials only.

The full details are on the [privacy page](https://snipekom.com/privacy.html).

## FAQ

**Does it cost anything?** No.

**Will it post to my Strava or change anything?** No. It only reads.

**Does it work for cycling?** Not yet. It's built around running PBs and running segments.

**Why do I have to reconnect every visit?** Strava limits how many people a small app can have connected at once. Disconnecting you when you leave frees your spot for someone else and means your data isn't kept. Your PBs are remembered in your own browser, so reconnecting is quick.

**Is this made by Strava?** No. snipeKOM is an independent project that uses the Strava API. It isn't affiliated with or endorsed by Strava.

## For developers

snipeKOM is a static web app with a small serverless backend on AWS (S3, CloudFront, Lambda and DynamoDB). It runs for about $0–1 a month and has no npm dependencies. The prediction model, data model, API, local setup and deployment are covered in the **[technical guide](docs/TECHNICAL.md)**.

```sh
npm test      # runs the test suite against a fake Strava (no network)
npm run dev   # local server at http://localhost:3000 (needs a .env, see .env.example)
```

---

<p align="center"><sub>Powered by Strava · snipeKOM is not affiliated with or endorsed by Strava.</sub></p>
