# DuckDuckGo and Startpage relay

A Cloudflare Worker cannot speak Tor, and duckduckgo shows a captcha to
datacenter addresses, so web results come through this relay. The relay runs `curl` over local Tor. POST `/ddg` returns HTML.
POST `/sp` takes a session, path and cookie and returns the Startpage status,
headers needed by the client and body as JSON. Both require `x-relay-secret`.

Needs: `tor`, `curl`, node >= 18 (or bun). It listens on 127.0.0.1 only.

## 1. Tor

```bash
sudo apt install tor curl           # or your distro's package
sudo systemctl enable --now tor     # SOCKS on 127.0.0.1:9050
```

## 2. The relay

The unit is now `metasearch-relay.service`. On an existing install, disable and
stop the old `ddg-relay.service` before enabling the new one, since both bind the
same port. Keep the existing `/etc/ddg-relay.env` and its secret; the commands
below are for a fresh install.

```bash
sudo mkdir -p /opt/metasearch && sudo cp -r relay /opt/metasearch/
echo "RELAY_SECRET=$(openssl rand -hex 24)" | sudo tee /etc/ddg-relay.env
sudo chmod 600 /etc/ddg-relay.env
sudo cp relay/metasearch-relay.service /etc/systemd/system/
sudo systemctl enable --now metasearch-relay
```

Check it (use the secret from `/etc/ddg-relay.env`):

```bash
curl -s -o /dev/null -w "%{http_code}\n" -X POST http://127.0.0.1:8788/ddg \
  -H "x-relay-secret: <secret>" -d '{"query":"rust programming language"}'   # 200
curl -s -o /dev/null -w "%{http_code}\n" -X POST http://127.0.0.1:8788/ddg \
  -H "x-relay-secret: wrong" -d '{"query":"x"}'                              # 401
```

## 3. Make it reachable by the Worker (no open port)

Tunnel publishes an HTTPS endpoint. The relay checks the shared secret.

```bash
cloudflared tunnel login
cloudflared tunnel create ddg-relay
cloudflared tunnel route dns ddg-relay ddg-relay.example.com
# ~/.cloudflared/config.yml:
#   tunnel: ddg-relay
#   credentials-file: /home/<you>/.cloudflared/<tunnel-id>.json
#   ingress:
#     - hostname: ddg-relay.example.com
#       service: http://127.0.0.1:8788
#     - service: http_status:404
sudo cloudflared service install
```

## 4. Tell the Worker

```bash
wrangler secret put DDG_RELAY_URL -c wrangler.cloud.toml      # https://ddg-relay.example.com/ddg
wrangler secret put DDG_RELAY_SECRET -c wrangler.cloud.toml   # the RELAY_SECRET value
```

Set the URL to the HTTPS endpoint ending in `/ddg`. The Worker derives
`/sp` from it. With either secret missing, both engines use direct requests.
Set `STARTPAGE_DIRECT = "true"` to keep only Startpage on direct requests.
Startpage can also fall back to direct requests on relay failure.

## Timing

- DuckDuckGo relay searches cover the first page only.
- The web page shows each new merge during a six-second window from the first
  usable response. A later update does not restart the timer.
- When aggregation ends, outstanding relay requests are cancelled. The relay
  stops curl on disconnect and limits its retry loop to 12 seconds even when
  a reverse proxy delays the disconnect.
- A 401 indicates a missing or incorrect secret. For a 502 check Tor and
  `journalctl -u metasearch-relay`.
