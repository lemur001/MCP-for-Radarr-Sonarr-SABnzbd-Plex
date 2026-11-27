// The feed page. Plain HTML, CSS and JS with no build step. All titles, plots
// and names are inserted with textContent, never as HTML.
// Note: the script avoids backticks and "${" so it can live in this template.

export const PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>Recommendations</title>
<style>
  :root {
    --bg: #0f1216; --panel: #171b21; --panel-2: #1e232b; --line: #2a3039;
    --text: #eef1f5; --muted: #b3bcc7; --faint: #8c96a3;
    --approve: #2f9e5b; --approve-text: #ffffff; --reject: #e5534b; --accent: #6cb6ff; --warn: #e0a83a;
    --radius: 14px;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; background: var(--bg); color: var(--text); }
  body { font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; -webkit-font-smoothing: antialiased; }
  h1, h2 { text-wrap: balance; margin: 0; }
  p { text-wrap: pretty; }
  a { color: var(--accent); }
  button { font: inherit; cursor: pointer; border-radius: 10px; border: 1px solid var(--line); background: var(--panel-2); color: var(--text); padding: 10px 16px; min-height: 44px; }
  button:disabled { opacity: .5; cursor: default; }
  button:focus-visible, a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

  header { position: sticky; top: 0; z-index: 5; background: color-mix(in srgb, var(--bg) 92%, transparent); backdrop-filter: blur(8px); border-bottom: 1px solid var(--line); }
  .bar { max-width: 860px; margin: 0 auto; padding: 14px 16px 0; display: flex; align-items: center; gap: 12px; }
  .bar h1 { font-size: 22px; font-weight: 750; flex: 1; }
  .more { background: var(--accent); border-color: var(--accent); color: #0b1a2b; font-weight: 650; }
  nav { max-width: 860px; margin: 0 auto; padding: 8px 8px 0; display: flex; gap: 2px; overflow-x: auto; }
  nav button { border: 0; border-bottom: 2px solid transparent; border-radius: 0; background: none; color: var(--muted); padding: 10px 12px; white-space: nowrap; }
  nav button[aria-current="true"] { color: var(--text); border-bottom-color: var(--accent); font-weight: 650; }
  .count { color: var(--faint); font-variant-numeric: tabular-nums; margin-left: 4px; }

  main { max-width: 860px; margin: 0 auto; padding: 16px 12px 80px; }
  .empty { color: var(--muted); text-align: center; padding: 48px 16px; }

  .card { display: grid; grid-template-columns: 120px 1fr; grid-template-areas: "poster head" "poster rest"; grid-template-rows: auto 1fr; column-gap: 16px; background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 14px; margin-bottom: 14px; }
  .card > .poster { grid-area: poster; }
  .card > .head { grid-area: head; }
  .card > .rest { grid-area: rest; }
  .poster { width: 120px; aspect-ratio: 2/3; border-radius: 10px; background: var(--panel-2); object-fit: cover; display: block; }
  .card h2 { font-size: 19px; font-weight: 700; line-height: 1.25; }
  .year { color: var(--muted); font-weight: 500; }
  .meta { color: var(--muted); font-size: 13.5px; margin-top: 4px; display: flex; flex-wrap: wrap; gap: 4px 10px; }
  .meta .rating { color: var(--warn); font-weight: 650; }
  .tag { display: inline-block; font-size: 12px; font-weight: 650; letter-spacing: .02em; padding: 2px 8px; border-radius: 999px; background: var(--panel-2); color: var(--muted); border: 1px solid var(--line); }
  .tagline { color: var(--muted); font-style: italic; margin: 8px 0 0; }
  .overview { margin: 8px 0 0; }
  .why { margin: 10px 0 0; padding: 10px 12px; background: var(--panel-2); border-radius: 10px; font-size: 14px; color: var(--muted); }
  .why strong { color: var(--text); font-weight: 650; }
  .why ul { margin: 4px 0 0; padding-left: 18px; }
  .credits { margin: 10px 0 0; font-size: 14px; color: var(--muted); }
  .credits b { color: var(--text); font-weight: 600; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .links { display: flex; flex-wrap: wrap; gap: 14px; margin-top: 10px; font-size: 14px; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
  .approve { background: var(--approve); border-color: var(--approve); color: var(--approve-text); font-weight: 650; }
  .reject { color: #ffb3ae; border-color: #6b2f2c; }
  .status { margin-top: 12px; padding: 10px 12px; border-radius: 10px; background: #13261b; border: 1px solid #24563a; color: #b9f0cb; font-size: 14px; font-weight: 600; }
  .progress { height: 6px; background: #24563a; border-radius: 999px; margin-top: 8px; overflow: hidden; }
  .progress > div { height: 100%; background: #4cc77a; }
  .note { color: var(--faint); font-size: 13px; margin-top: 8px; }

  .toast { position: fixed; left: 50%; bottom: 20px; transform: translateX(-50%); background: #263040; color: var(--text); border: 1px solid var(--line); border-radius: 12px; padding: 10px 14px; display: flex; gap: 14px; align-items: center; box-shadow: 0 8px 30px rgba(0,0,0,.4); max-width: calc(100% - 24px); }
  .toast button { min-height: 36px; padding: 6px 12px; }
  .toast[hidden] { display: none; }

  @media (max-width: 520px) {
    .card { grid-template-columns: 84px 1fr; grid-template-areas: "poster head" "rest rest"; column-gap: 12px; padding: 12px; }
    .card > .rest { margin-top: 4px; }
    .poster { width: 84px; }
    .card h2 { font-size: 17px; }
    .actions button { flex: 1 1 auto; }
  }
</style>
</head>
<body>
<header>
  <div class="bar">
    <h1>Recommendations</h1>
    <button class="more" id="more" type="button">Find more</button>
  </div>
  <nav aria-label="Views">
    <button type="button" data-view="feed">Feed<span class="count" data-count="feed"></span></button>
    <button type="button" data-view="passed">Passed<span class="count" data-count="passed"></span></button>
    <button type="button" data-view="rejected">Rejected<span class="count" data-count="rejected"></span></button>
    <button type="button" data-view="watched">Watched<span class="count" data-count="watched"></span></button>
  </nav>
</header>
<main id="list" aria-live="polite"><p class="empty">Loading…</p></main>
<div class="toast" id="toast" role="status" hidden><span id="toast-text"></span><button type="button" id="toast-undo" hidden>Undo</button></div>

<script>
(function () {
  var view = "feed";
  var state = { readOnly: false, passCooldownDays: 28 };
  var list = document.getElementById("list");
  var toast = document.getElementById("toast");
  var toastText = document.getElementById("toast-text");
  var toastUndo = document.getElementById("toast-undo");
  var toastTimer = null;

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) for (var k in attrs) {
      if (k === "text") node.textContent = attrs[k];
      else if (k === "class") node.className = attrs[k];
      else node.setAttribute(k, attrs[k]);
    }
    (children || []).forEach(function (c) { if (c) node.appendChild(typeof c === "string" ? document.createTextNode(c) : c); });
    return node;
  }

  function api(method, path, body) {
    var opts = { method: method, headers: { "X-Media-MCP": "1" } };
    if (body) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
    return fetch(path, opts).then(function (r) {
      return r.json().then(function (data) {
        if (!r.ok) throw new Error(data.error || data.message || ("Request failed (" + r.status + ")"));
        return data;
      });
    });
  }

  function showToast(text, undo) {
    clearTimeout(toastTimer);
    toastText.textContent = text;
    toastUndo.hidden = !undo;
    toastUndo.onclick = undo ? function () { toast.hidden = true; undo(); } : null;
    toast.hidden = false;
    toastTimer = setTimeout(function () { toast.hidden = true; }, undo ? 7000 : 4000);
  }

  function hours(min) {
    if (!min) return null;
    var h = Math.floor(min / 60), m = min % 60;
    return h ? (h + "h" + (m ? " " + m + "m" : "")) : (m + "m");
  }

  function titleCase(s) { return s.replace(/\b\w/g, function (c) { return c.toUpperCase(); }); }

  function card(r) {
    var d = r.details || { cast: [], directors: [], streaming: [] };
    var poster = d.posterPath
      ? el("img", { class: "poster", src: "https://image.tmdb.org/t/p/w342" + d.posterPath, alt: "", loading: "lazy" })
      : el("div", { class: "poster", "aria-hidden": "true" });

    var meta = el("div", { class: "meta" });
    meta.appendChild(el("span", { class: "tag", text: r.mediaType === "movie" ? "Movie" : "TV" }));
    if (r.mediaType === "movie" && hours(d.runtimeMinutes)) meta.appendChild(el("span", { text: hours(d.runtimeMinutes) }));
    if (r.mediaType === "tv" && d.seasons) meta.appendChild(el("span", { text: d.seasons + (d.seasons > 1 ? " seasons" : " season") + (d.network ? " on " + d.network : "") }));
    if (d.certification) meta.appendChild(el("span", { text: d.certification }));
    if (r.genres && r.genres.length) meta.appendChild(el("span", { text: r.genres.slice(0, 3).map(titleCase).join(", ") }));
    if (r.rating) meta.appendChild(el("span", { class: "rating", text: "★ " + r.rating.toFixed(1) }));
    if (r.releaseDate && new Date(r.releaseDate) > new Date()) meta.appendChild(el("span", { text: "Out " + r.releaseDate }));

    var head = el("div", { class: "head" }, [
      el("h2", null, [r.title + " ", r.year ? el("span", { class: "year", text: "(" + r.year + ")" }) : null]),
      meta,
    ]);
    var body = el("div", { class: "rest" }, [
      d.tagline ? el("p", { class: "tagline", text: d.tagline }) : null,
      r.overview ? el("p", { class: "overview", text: r.overview }) : null,
    ]);

    if (r.reasons && r.reasons.length) {
      var ul = el("ul");
      r.reasons.forEach(function (reason) { ul.appendChild(el("li", { text: reason })); });
      body.appendChild(el("div", { class: "why" }, [el("strong", { text: "Why it's here" }), ul]));
    }

    var credits = el("div", { class: "credits" });
    if (d.cast.length) credits.appendChild(el("div", null, [el("b", { text: "Starring " }), d.cast.slice(0, 4).join(", ")]));
    if (d.directors.length) credits.appendChild(el("div", null, [el("b", { text: (r.mediaType === "movie" ? "Directed by " : "Created by ") }), d.directors.slice(0, 3).join(", ")]));
    if (credits.childNodes.length) body.appendChild(credits);

    if (d.streaming.length) {
      var chips = el("div", { class: "chips" }, [el("span", { class: "note", text: "Streaming on" })]);
      d.streaming.slice(0, 6).forEach(function (s) { chips.appendChild(el("span", { class: "tag", text: s })); });
      body.appendChild(chips);
    }

    var links = el("div", { class: "links" });
    if (d.trailerYoutubeKey) links.appendChild(el("a", { href: "https://www.youtube.com/watch?v=" + encodeURIComponent(d.trailerYoutubeKey), target: "_blank", rel: "noopener", text: "Watch trailer" }));
    links.appendChild(el("a", { href: "https://www.themoviedb.org/" + (r.mediaType === "movie" ? "movie/" : "tv/") + r.tmdbId, target: "_blank", rel: "noopener", text: "TMDB" }));
    if (d.imdbId) links.appendChild(el("a", { href: "https://www.imdb.com/title/" + encodeURIComponent(d.imdbId) + "/", target: "_blank", rel: "noopener", text: "IMDb" }));
    body.appendChild(links);

    if (r.status === "added") {
      var p = r.pipeline || { label: "Requested" };
      var status = el("div", { class: "status", text: "Added · " + p.label + (p.progress != null ? " · " + p.progress + "%" : "") });
      if (p.progress != null) status.appendChild(el("div", { class: "progress" }, [el("div", { style: "width:" + Math.max(2, Math.min(100, p.progress)) + "%" })]));
      body.appendChild(status);
    }
    if (r.status === "rejected" && r.rejectReason) body.appendChild(el("p", { class: "note", text: "Reason: " + r.rejectReason }));
    if (r.status === "passed") body.appendChild(el("p", { class: "note", text: "Passed" + (r.passCount > 1 ? " " + r.passCount + " times" : "") + ". It can come back after " + state.passCooldownDays + " days if it still fits." }));
    if (r.status === "watched") body.appendChild(el("p", { class: "note", text: "Watched" + (r.watchedBy === "plex" ? " in Plex" : "") + (r.watchedAt ? " on " + r.watchedAt.slice(0, 10) : "") }));

    var actions = el("div", { class: "actions" });
    function btn(label, cls, action, after) {
      var b = el("button", { type: "button", class: cls || "", text: label });
      b.disabled = state.readOnly;
      b.onclick = function () { act(r, action, b, after); };
      actions.appendChild(b);
    }
    if (r.status === "pending") {
      btn("Approve", "approve", "approve");
      btn("Pass", "", "pass");
      btn("Reject", "reject", "reject");
    } else if (r.status === "added") {
      btn("Mark watched", "", "watched");
    } else if (r.status === "passed") {
      btn("Approve", "approve", "approve");
      btn("Back to feed", "", "restore");
      btn("Reject", "reject", "reject");
    } else if (r.status === "rejected") {
      btn("Back to feed", "", "restore");
    }
    if (actions.childNodes.length) body.appendChild(actions);

    var article = el("article", { class: "card", "data-id": r.id }, [poster, head, body]);
    return article;
  }

  var UNDO = { reject: "restore", pass: "restore" };
  var DONE = { approve: "Requested", pass: "Passed", reject: "Rejected", restore: "Back in the feed:", watched: "Marked watched:" };

  function act(r, action, button, after) {
    button.disabled = true;
    api("POST", "/api/items/" + r.id + "/" + action).then(function () {
      var undo = UNDO[action] ? function () { api("POST", "/api/items/" + r.id + "/" + UNDO[action]).then(load).catch(function (e) { showToast(e.message); }); } : null;
      showToast(DONE[action] + " " + r.title, undo);
      load();
    }).catch(function (e) { button.disabled = false; showToast(e.message); });
  }

  function load() {
    return api("GET", "/api/feed?view=" + view).then(function (data) {
      state.readOnly = data.readOnly;
      state.passCooldownDays = data.passCooldownDays;
      var counts = data.counts;
      var c = { feed: counts.pending + counts.added, passed: counts.passed, rejected: counts.rejected, watched: counts.watched };
      document.querySelectorAll("[data-count]").forEach(function (n) { n.textContent = c[n.dataset.count] ? String(c[n.dataset.count]) : ""; });
      document.getElementById("more").disabled = data.readOnly;
      list.textContent = "";
      if (!data.items.length) {
        var msg = { feed: "Nothing waiting. Tap Find more for new recommendations.", passed: "Nothing passed.", rejected: "Nothing rejected.", watched: "Nothing watched yet." }[view];
        list.appendChild(el("p", { class: "empty", text: msg }));
        return;
      }
      data.items.forEach(function (r) { list.appendChild(card(r)); });
    }).catch(function (e) { list.textContent = ""; list.appendChild(el("p", { class: "empty", text: "Could not load: " + e.message })); });
  }

  document.querySelectorAll("nav button").forEach(function (b) {
    b.onclick = function () {
      view = b.dataset.view;
      document.querySelectorAll("nav button").forEach(function (x) { x.setAttribute("aria-current", x === b ? "true" : "false"); });
      window.scrollTo(0, 0);
      load();
    };
    b.setAttribute("aria-current", b.dataset.view === view ? "true" : "false");
  });

  document.getElementById("more").onclick = function () {
    var b = this;
    b.disabled = true;
    b.textContent = "Looking…";
    api("POST", "/api/generate", { count: 5 }).then(function (res) {
      var parts = [res.new + " new"];
      if (res.back) parts.push(res.back + " back after passing");
      showToast(parts.join(", ") + " added to the top of the feed");
      if (view !== "feed") document.querySelector('nav button[data-view="feed"]').click(); else load();
    }).catch(function (e) { showToast(e.message); }).finally(function () { b.disabled = false; b.textContent = "Find more"; });
  };

  load();
  setInterval(function () { if (view === "feed" && document.visibilityState === "visible") load(); }, 60000);
})();
</script>
</body>
</html>`;
