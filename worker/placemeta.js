// The title and link preview for a place's page. The page itself is one static file, so without this a
// shared link (public/app.js, the Share button) would preview the same in Messages for every place.

export function placeMeta(origin, { zip, city, state }, view) {
  const name = `${city}, ${state}`;
  if (view === "forecast") {
    return {
      url: `${origin}/?zip=${zip}&view=forecast`,
      title: `${name} 7-day forecast`,
      description: `The week ahead in ${name}: the best day to be outside, a nice weather score for every day, and each day hour by hour.`,
    };
  }
  if (view !== "live" && view !== "year") {
    return {
      url: `${origin}/?zip=${zip}`,
      title: `${name} weather`,
      description: `Weather right now, the week ahead and a typical year in ${name}, with a nice weather score for every day.`,
    };
  }
  return view === "live"
    ? {
      url: `${origin}/?zip=${zip}&view=live`,
      title: `${name} weather right now`,
      description: `Current conditions and the next 24 hours in ${name}, next to what's normal for the date.`,
    }
    : {
      url: `${origin}/?zip=${zip}&view=year`,
      title: `${name} weather all year`,
      description: `When the weather is nicest in ${name}: temperature, rain, humidity, wind and clouds through a typical year.`,
    };
}

export function withPlaceMeta(response, meta) {
  if (typeof HTMLRewriter === "undefined") return response; // Node tests
  if (!(response.headers.get("Content-Type") || "").includes("text/html")) return response;
  const content = (value) => ({ element: (el) => { el.setAttribute("content", value); } });
  return new HTMLRewriter()
    .on("title", { element: (el) => { el.setInnerContent(`${meta.title} · Fairweather`); } })
    .on('meta[name="description"]', content(meta.description))
    .on('meta[property="og:title"]', content(meta.title))
    .on('meta[property="og:description"]', content(meta.description))
    .on('meta[property="og:type"]', { element: (el) => { el.after(`<meta property="og:url" content="${meta.url.replace(/&/g, "&amp;")}">`, { html: true }); } })
    .transform(response);
}
