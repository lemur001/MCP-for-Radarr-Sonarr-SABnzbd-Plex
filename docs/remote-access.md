# Remote access: Claude on the web and phone, ChatGPT, and other hosted clients

Most people only need local access (Claude Code, Claude Desktop and other apps that start the server themselves). Read this only if you want to use the server from an assistant that runs in the cloud.

Hosted assistants connect from their company's servers, not from your device. So the server needs:

1. **A public HTTPS address.** This guide uses a free [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/), so you open no ports on your router.
2. **A login in front of it.** Without one, anyone who finds the address can queue downloads and change your setup. This guide uses [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/) with Managed OAuth, which acts as the OAuth login that Claude's connectors expect. Cloudflare Zero Trust is free for up to 50 users.

You need a free Cloudflare account and a domain whose DNS is on Cloudflare. Throughout this guide, `media.example.com` stands for the hostname you choose and `myteam` for your Zero Trust team name.

## 1. Run the server in HTTP mode

Add to `~/.config/media-mcp/.env`:

```bash
MEDIA_MCP_HOST=127.0.0.1   # only the tunnel can reach it
MEDIA_MCP_PORT=3000        # any free port
```

Then install it as a service:

```bash
deploy/install-http-service.sh
curl -s http://127.0.0.1:3000/health
```

The server refuses to listen on a non-loopback address without authentication unless you set `MEDIA_MCP_ALLOW_UNAUTHENTICATED=true`.

## 2. Create the tunnel

Install [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/), then:

```bash
cloudflared tunnel login                 # pick your domain in the browser
cloudflared tunnel create media-mcp
```

Create `~/.cloudflared/media-mcp.yml`, using the tunnel id that `create` printed:

```yaml
tunnel: <TUNNEL-ID>
credentials-file: /home/<you>/.cloudflared/<TUNNEL-ID>.json
ingress:
  - hostname: media.example.com
    service: http://localhost:3000
  - service: http_status:404
```

Point the hostname at the tunnel, either with `cloudflared tunnel route dns media-mcp media.example.com` or by adding a proxied `CNAME` record named `media` with target `<TUNNEL-ID>.cfargotunnel.com` in the Cloudflare DNS page. (`route dns` uses the domain you picked at `tunnel login`; if you have several domains, the manual record is safer.)

Run it as a service with `cloudflared service install`, or as a user service like the one in `deploy/`.

**Do step 3 before adding the DNS record**, or the server is briefly public with no login.

## 3. Protect it with Cloudflare Access

In the [Zero Trust dashboard](https://one.dash.cloudflare.com/):

1. **Access controls > Applications > Add an application > Self-hosted.**
2. Application domain: `media.example.com`.
3. Add a policy: **Action** Allow, **Include** Emails, and list the addresses that may use it. Choose a login method (the built-in one-time email code works with no extra setup).
4. Save, then open the application again and go to **Advanced settings**. Turn on **Managed OAuth**, and under **Allowed redirect URIs** add the callback address of each assistant you will connect. For Claude (web, desktop and mobile): `https://claude.ai/api/mcp/auth_callback`.
5. Save.

Then tell the server to check every request for Access's signed token, so nothing gets in another way. Add to `~/.config/media-mcp/.env`:

```bash
CF_ACCESS_TEAM_DOMAIN=myteam.cloudflareaccess.com   # Zero Trust > Settings shows the team domain
CF_ACCESS_AUD=<Application Audience (AUD) tag>       # on the application's Basic information / Overview tab
```

and restart: `systemctl --user restart media-mcp-http`. Without a valid token, the server now answers 403.

## 4. Connect your assistant

**Claude:** Settings > Connectors > Add custom connector, URL `https://media.example.com/mcp`. Leave the OAuth settings at their defaults. Claude opens a Cloudflare login page; sign in with an allowed email. The connector then works on the web, the desktop app and the phone app.

**Other assistants:** add `https://media.example.com/mcp` as a remote MCP server with OAuth, and add that assistant's OAuth callback address to **Allowed redirect URIs** in step 3.

## Tips

- `MEDIA_MCP_READ_ONLY=true` in the env file hides every tool that changes something, if you only want to browse remotely.
- To shut remote access off: `systemctl --user disable --now media-mcp-http`, then delete the tunnel (`cloudflared tunnel delete media-mcp`) and its DNS record.
- If Claude's connector fails, `journalctl --user -u media-mcp-http -f` shows whether requests arrive and why any were refused.
