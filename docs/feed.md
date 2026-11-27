# The recommendation feed page

A web page for going through recommendations: poster, runtime or seasons, rating, genres, cast, director or creators, plot, a trailer link, where it is streaming, and why it was picked. Newest first.

| Button | What happens |
|---|---|
| **Approve** | Requests it in Seerr, which sends it to Radarr or Sonarr and starts the download. It stays in the feed as **Added**, with live progress (requested, downloading, waiting for Plex, ready), until it is watched. |
| **Pass** | Off the feed for now. If it still fits your watch history after the cooldown (28 days by default), it can come back. |
| **Reject** | Never suggested again. The **Rejected** tab lists these, with **Back to feed** to undo. |
| **Mark watched** | For titles watched outside Plex. Otherwise Plex decides: a movie once played, a show once every episode is played. Watched titles drop off the feed. |

**Find more** adds a new batch to the top. The weekly timer (`deploy/install-timer.sh`) does the same on a schedule.

## Run it

```bash
deploy/install-service.sh web
```

It serves on `http://127.0.0.1:3001/`. Settings in `~/.config/media-mcp/.env`:

| Variable | Default | |
|---|---|---|
| `MEDIA_MCP_WEB_PORT` | `3001` | |
| `MEDIA_MCP_WEB_HOST` | `127.0.0.1` | Other addresses also need `MEDIA_MCP_WEB_ALLOW_REMOTE=true`. |
| `MEDIA_MCP_REGION` | `US` | Country for streaming services and age ratings. |
| `MEDIA_MCP_PASS_COOLDOWN_DAYS` | `28` | How long a passed title stays away. |
| `MEDIA_MCP_READ_ONLY` | off | Shows the feed but disables every button. |

## Reach it from your phone with Tailscale

The page has no login, so it listens only on the machine itself. [Tailscale](https://tailscale.com/) (free for personal use) makes it reachable from your own devices and nobody else's, with no ports opened on your router.

1. Install Tailscale on the media server and sign in:
   ```bash
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up --operator="$USER"
   ```
2. Install the Tailscale app on your phone and computer, signed in to the same account.
3. Publish the page to your devices only:
   ```bash
   tailscale serve --bg 3001
   ```
   If it asks you to enable HTTPS for your tailnet, follow the link it prints, then run it again. It prints the address, something like `https://media-server.your-tailnet.ts.net`.

`tailscale serve` is private to your tailnet. Do not use `tailscale funnel`, which publishes to the whole internet.

Without Tailscale, the page works at `http://127.0.0.1:3001/` on the server itself, or anywhere you can forward that port securely (for example `ssh -L 3001:127.0.0.1:3001 your-server`).

## Safety

Buttons on the page only work when the request comes from the page itself: each one needs a custom header and a matching origin, so another website open in your browser cannot approve downloads. Every title, plot and name is inserted as plain text, never as HTML.
