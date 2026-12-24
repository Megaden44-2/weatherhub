// About, privacy policy and terms of use: the pages an ad network (and visitors) expect a site to have.
// Rendered with the city guides' page template (worker/pages.js) at /about, /about-data, /privacy and /terms.
//
// The privacy policy describes ads as they will work once they are switched on (ADS_ENABLED in
// wrangler.jsonc); until then it says no ads run yet. Keep it in step with what the site really does.

const UPDATED = "December 16, 2026";

import { BANDS_TEXT, SCORE_TEXT } from "./scoretext.js";

export const INFO_PAGES = {
  "/about": ({ ads }) => ({
    title: "About Fairweather",
    description: "Fairweather shows what the weather is like all year for any US zip code or city, from 10 years of daily weather history, with a nice weather score.",
    body: `
<section class="hero">
  <h1>About Fairweather</h1>
  <p class="intro">Fairweather shows what the weather is really like through the year, anywhere in the US, so you can pick when to visit, where to move or when to plan the trip.</p>
</section>
<section class="card prose">
  <h2 class="label">What it shows</h2>
  <p>Look up any US zip code or city to see its average year: temperature, feels-like temperature, rain and snow, humidity, wind, clouds, UV, air quality and pollen. A Fairweather score rates every day of the year from 0 to 100, the same way for everyone. The <a href="/map">weather map</a> compares the whole country, and the <a href="/weather">city guides</a> show the best time to visit the biggest US cities.</p>
  <h2 class="label">Where the numbers come from</h2>
  <p>Daily weather history (2016 to 2025) comes from the nearest <a href="https://www.ncei.noaa.gov/products/land-based-station/integrated-surface-database">NOAA</a> airport weather stations, with temperatures adjusted to each zip code's own NOAA nClimGrid normals. Daytime cloud cover and UV come from weather satellites, through the US Department of Energy's National Solar Radiation Database (NSRDB), since airport sensors only see low clouds. Rain and snow are matched to NOAA's 1991-2020 station normals, air quality is EPA's measured daily AQI, and zip code locations come from the US Census Bureau. Forecasts and live conditions come from the <a href="https://www.weather.gov/">National Weather Service</a> and NOAA's airport reports, the live map's rain and snow from the Weather Service's radar, this year so far from NOAA's daily station records, and live air quality from EPA's <a href="https://www.airnow.gov/">AirNow</a>. Pollen is an estimate from each place's weather, since there is no free US pollen history.</p>
  <h2 class="label">Who runs it</h2>
  <p>Fairweather is an independent project${ads ? ", supported by ads. Signed-in visitors can remove the ads with a subscription" : ""}. It isn't affiliated with any weather service or government agency.</p>
  <h2 class="label">Contact</h2>
  <p>Questions, ideas or a number that looks wrong? <a href="#feedback" class="feedback-btn">Send us a message</a>. Add your email if you'd like a reply.</p>
</section>`,
  }),

  "/about-data": () => ({
    title: "About the data | Fairweather",
    description: "Where Fairweather's weather history, normals, cloud cover, UV, air quality, pollen and forecasts come from, and how the nice weather score works.",
    body: `
<section class="hero">
  <h1>About the data</h1>
  <p class="intro">Where each number on a zip code's page comes from, and how the Fairweather score is put together. To see the stations behind one place, with their distance, height and corrections, open "Where these numbers come from" at the bottom of its page.</p>
</section>
<section class="card prose">
  <h2 class="label">Temperature, humidity and wind</h2>
  <p>Averages of 10 years (2016 to 2025) of daily records from the nearest <a href="https://www.ncei.noaa.gov/products/land-based-station/integrated-surface-database">NOAA</a> airport weather stations, with temperatures adjusted to each zip code's own NOAA normals, then smoothed over 31 days so one odd week doesn't show up as a bump.</p>
  <p>Wind can change a lot within a few miles, so in the lower 48 each airport's wind is adjusted to where people in the zip code live, using how NOAA's HRRR weather model (a 2-mile grid that knows hills, coasts and cities) compares the two spots. It's then lowered 14%, since airports are more open than the places around them.</p>
  <h2 class="label">Wind gusts</h2>
  <p>Each day's peak gust is the fastest 5-second wind NOAA recorded that day (GHCN-Daily) at the nearest of about 940 airports that measure it, within 95 miles, 2016 to 2025. The chart shows the typical peak and its usual range (the middle 80% of days), and gusty days are days with a peak of 40 mph or more. Gusts are shown as measured and don't count toward the Fairweather score. The map's gust layer blends the 4 nearest of those airports.</p>
  <h2 class="label">Rain and snow</h2>
  <p>Rain, rainy days and snow are matched to NOAA's 1991-2020 station normals for each zip code.</p>
  <h2 class="label">Cloud cover</h2>
  <p>Clouds are the share of the daytime sky covered, 2016 to 2025, from weather satellites: the US Department of Energy's <a href="https://nsrdb.nrel.gov/">National Solar Radiation Database</a> (NSRDB) turns their pictures into clouds and sunlight every 30 minutes on a 2.5-mile grid, and we average the 5 miles around each zip code. Airport sensors only see clouds below 12,000 feet.</p>
  <p>We tested this against 14 NOAA stations that measure how much of the sky is covered. Our cloud cover for a single day was off by 6 points on average, against 14 for the weather model (ERA5) we used before. In northern Alaska, which the satellite record doesn't cover, clouds still come from ERA5 (contains modified Copernicus Climate Change Service information).</p>
  <h2 class="label">UV index</h2>
  <p>UV is the day's peak, worked out from the sun's height, the season's usual ozone, elevation and how much sunlight the satellites saw getting through the clouds. The formula is fitted to UV measured at the same NOAA stations, where a single day's peak is off by 0.5 on average. Live UV uses the same formula with the clouds reported or forecast.</p>
  <h2 class="label">Air quality</h2>
  <p>Air quality is EPA's measured daily AQI from <a href="https://www.epa.gov/outdoor-air-quality-data">EPA AirData</a>, blended from the 3 nearest monitoring stations within 155 miles. Live air quality comes from EPA's <a href="https://www.airnow.gov/">AirNow</a>.</p>
  <h2 class="label">Pollen</h2>
  <p>Pollen is estimated from each place's weather, timed to match allergy-station research (Lo et al. 2019), since there's no free US pollen history.</p>
  <h2 class="label">Forecasts and this year so far</h2>
  <p>Forecasts and live conditions come from the <a href="https://www.weather.gov/">National Weather Service</a> and NOAA's airport reports. A zip code's current temperature, humidity and wind start from the nearest airport's latest report and are corrected to that spot with NOAA's map of current conditions (RTMA), which accounts for hills and coasts. We tested this at 170 airports, estimating each one from its nearest neighbor: the average miss in temperature fell from 2.4°F to 1.6°F, and from 5.4°F to 2.0°F where the two were more than 330 feet apart in height. Clouds, rain and snow stay as the airport reported them. The live map's temperature, feels like, humidity, wind, clouds and UV come from that same NOAA map, which blends station reports with its weather model about every 1.5 miles; we show it about every 3 miles. Zoomed in, the live and typical-year maps also adjust most layers to the hills and valleys inside each grid square, going by how the values nearby change with height. Clouds, gusts and air quality aren't adjusted. Its Fairweather score is scored spot by spot from the Weather Service's forecast maps for the whole day. The forecast map uses the same Weather Service forecast maps for each of the next 7 days; rain amounts stop after about 3 days, so later scores go by the chance of rain alone. The live map's air quality comes from EPA's AirNow monitors, with NOAA's air quality forecast filling in between them. The live map's rain and snow layer is the Weather Service's radar, updated about every 5 minutes. This year's line comes from NOAA's daily station records.</p>
  <h2 class="label">Tides</h2>
  <p>Places within 10 miles of one of NOAA's <a href="https://tidesandcurrents.noaa.gov/">tide stations</a> show its predicted high and low tides on Live and Forecast. That includes rivers the tide reaches. Heights are measured from the average of each day's lowest tide, so an unusually low tide can be below zero. They're predictions from the moon and sun: wind and storms can push the water higher or lower, so don't use them for navigation. Tides don't count toward the Fairweather score.</p>
  <h2 class="label">The Fairweather score</h2>
  <p>${SCORE_TEXT} ${BANDS_TEXT} A date's typical score is the average of its actual days over 10 years, and everyone sees the same score. Air quality and pollen have their own cards and don't change it.</p>
  <h2 class="label">Zip codes</h2>
  <p>Zip code locations come from the US Census Bureau.</p>
  <h2 class="label">Something look wrong?</h2>
  <p><a href="#feedback" class="feedback-btn">Send us a message</a> with the zip code and what you expected.</p>
</section>`,
  }),

  "/privacy": ({ ads }) => ({
    title: "Privacy Policy | Fairweather",
    description: "What Fairweather collects, how it uses cookies and ads, and your choices.",
    body: `
<section class="hero">
  <h1>Privacy policy</h1>
  <p class="intro">Last updated ${UPDATED}. This policy covers fairweather.megaden.cc.</p>
</section>
<section class="card prose">
  <h2 class="label">The short version</h2>
  <p>You can use Fairweather without an account. We keep only what we need to run the site and your account, and we don't sell your information.${ads ? " Ads on the site are served by Google, which uses cookies as described below." : ""}</p>

  <h2 class="label">What we collect</h2>
  <ul>
    <li><strong>Searches.</strong> The zip codes and cities you look up are sent to our server to load their weather. Places that get looked up may appear on the public leaderboard and city guides; this never includes who looked them up.</li>
    <li><strong>Your rough location.</strong> When you open the home page, our host (Cloudflare) tells us the zip code your internet connection appears to come from, so we can show your local weather. We don't store it.</li>
    <li><strong>Your device's location, if you share it.</strong> If you press "Use my location" and allow it in your browser, the page sends your position, rounded to about 100 meters, to our server to find the nearest zip code. After you've allowed it once, the home page does this each time it opens, until you turn location off for this site in your browser. We don't store your position.</li>
    <li><strong>Accounts.</strong> If you create an account we store your email address, a securely hashed password (never the password itself), and your saved places. If you use Sign in with Google, Google tells us only your email address and that it's verified; we don't get your Google password, name, contacts or anything else, and the account has no password unless you add one.</li>
    <li><strong>Great-day alerts.</strong> If you turn on alerts, we store your browser's notification address (made by your browser's push service, such as Google or Apple), your saved places, units and time zone, so we can check tomorrow's forecast for you each evening. Turning alerts off deletes them.</li>
    <li><strong>Great-day emails.</strong> If you turn on emails, we use your account's email address, saved places and units, plus your time zone, to email you when tomorrow looks great, or each Sunday with the week ahead if you turn on the weekly email. We send them through Resend, our email provider. Every email has an unsubscribe link.</li>
    <li><strong>Feedback.</strong> If you send feedback we store your message, the email address if you add one, the page you were on, your screen size, theme and browser version.</li>
    <li><strong>Security.</strong> To stop abuse, sign-in and sign-up attempts are counted per IP address for up to 24 hours. Our host keeps standard server logs for a short time.</li>
  </ul>

  <h2 class="label">Cookies and local storage</h2>
  <p>When you sign in we set one cookie that keeps you signed in (Sign in with Google also sets a short-lived cookie for the few seconds you're at Google, to check it's really you coming back). Your browser also stores your settings (units, theme, saved places, whether you've seen the tour, and how many times you've visited and looked at each place, so we only suggest an account to people who keep coming back) on your device; they aren't sent to us unless you're signed in.</p>
  ${ads ? `<h2 class="label">Ads</h2>
  <p>We show ads from Google AdSense. Google and its partners use cookies and similar technology to serve ads based on your visits to this and other websites, and to measure them. You can turn off personalized ads at <a href="https://adssettings.google.com/">Google's Ad Settings</a>, learn more at <a href="https://policies.google.com/technologies/partner-sites">how Google uses information from sites that use its services</a>, or opt out of many ad networks at <a href="https://www.aboutads.info/choices/">aboutads.info</a>. Visitors in the European Economic Area, the UK and Switzerland are asked for consent first, through a message from Google, and can change their choice at any time from the link the message leaves on the page.</p>` : `<h2 class="label">Ads</h2>
  <p>Fairweather doesn't show ads yet. If that changes, this policy will be updated first to explain the ad provider's cookies and your choices.</p>`}

  <h2 class="label">Who else handles your data</h2>
  <p>Cloudflare hosts the site and its database. Forecast and air quality lookups go to the National Weather Service, NOAA and EPA AirNow with only the location's coordinates, never anything about you. Map tiles load from OpenFreeMap and, when you zoom in, land heights from Amazon Web Services' open data; each sees your IP address like any website you load files from.${ads ? " Google serves the ads as described above. If you buy an ad-free subscription, Stripe handles the payment; we never see your card number, only whether your subscription is active." : ""}</p>

  <h2 class="label">Your choices</h2>
  <ul>
    <li>Delete your account, with its saved places and settings, any time from the account menu in Favorites.</li>
    <li>Clear what's stored on your device by clearing this site's data in your browser.</li>
    <li>Ask what we hold about you, or ask us to delete feedback you sent, through the <a href="#feedback" class="feedback-btn">feedback form</a>.</li>
  </ul>

  <h2 class="label">Children</h2>
  <p>Fairweather isn't directed at children under 13 and we don't knowingly collect information from them.</p>

  <h2 class="label">Changes</h2>
  <p>If this policy changes, we'll update the date at the top of this page.</p>
</section>`,
  }),

  "/terms": () => ({
    title: "Terms of Use | Fairweather",
    description: "The terms for using Fairweather and its weather data.",
    body: `
<section class="hero">
  <h1>Terms of use</h1>
  <p class="intro">Last updated ${UPDATED}. By using fairweather.megaden.cc you agree to these terms.</p>
</section>
<section class="card prose">
  <h2 class="label">For information only</h2>
  <p>Fairweather shows long-term averages and estimates built from historical weather data, plus forecasts from the National Weather Service. They can be wrong, and a typical year is not a promise about any particular day. Don't rely on Fairweather for safety decisions; follow the National Weather Service and local officials for warnings.</p>
  <h2 class="label">Your account</h2>
  <p>Keep your password to yourself. You're responsible for what happens under your account. We may remove accounts that abuse the site.</p>
  <h2 class="label">Fair use</h2>
  <p>Please don't scrape the site in bulk, overload it, or try to get around its limits. The weather data comes from US government sources (NOAA, the National Weather Service, EPA, the Department of Energy) and ERA5 (Copernicus); if you want the raw data, get it from them.</p>
  <h2 class="label">No warranty</h2>
  <p>The site is provided as is, without warranties of any kind. To the extent the law allows, we aren't liable for any loss from using it or relying on it.</p>
  <h2 class="label">Changes</h2>
  <p>We may change the site or these terms. If the terms change, we'll update the date at the top of this page.</p>
  <h2 class="label">Contact</h2>
  <p>Questions? <a href="#feedback" class="feedback-btn">Send us a message</a>.</p>
</section>`,
  }),
};
