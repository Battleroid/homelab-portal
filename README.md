# homelab portal

A start page for your homelab. It shows your services as link columns with live health
glyphs, plus metric panels that query Prometheus. The layout (order, hidden links, custom
links, columns, panels, colors) is saved on the server, so every browser that opens the page
sees the same thing.

- **Links** come from `config/seed.json`. You can also have them generated automatically from
  your Docker containers' labels or from your Ansible inventory (see
  [Automatic links](#automatic-links)). Links you add in the page are kept either way.
- **Health glyphs** come from [blackbox_exporter](https://github.com/prometheus/blackbox_exporter)
  probes in Prometheus. They're optional.
- **Panels** are PromQL queries with units, sparklines, rotating slides and presets. They're
  optional too, and without Prometheus the page is just a link page.

No build step and no database. It's a static page (`site/`), a small standard-library Python state API
(`api/server.py`), and Caddy in front of both.

```
browser ──► web (Caddy, :8080)
              ├─ /           site/            the page
              ├─ /seed.json  config/seed.json (or the discovery sidecar's output)
              ├─ /api/*      api:8080         saves/loads the layout (state.json)
              └─ /prom/*     $PROMETHEUS_URL  only /api/v1/query and /api/v1/query_range
```

## Quick start

Requires Docker with the Compose plugin.

```bash
git clone https://github.com/battleroid/homelab-portal.git
cd homelab-portal
cp .env.example .env          # optional: port, Prometheus URL
$EDITOR config/seed.json      # your links (see below)
docker compose up -d
```

Open `http://<docker-host>:8080`. Edits to `config/seed.json` show up on the next page load,
with no restart needed.

## Configuration

### `.env`

| Variable | Default | Meaning |
|---|---|---|
| `PORTAL_PORT` | `8080` | host port |
| `PORTAL_ADDRESS` | `:80` | Caddy site address. `:80` means plain HTTP on any hostname. Use a hostname for automatic HTTPS (see [TLS](#tls)) |
| `PROMETHEUS_URL` | `http://prometheus:9090` | your Prometheus as the `web` container sees it, e.g. `http://192.168.1.10:9090` |
| `LOKI_URL` | | your Loki, for [log panels](#log-panels), e.g. `http://192.168.1.11:3100`. Unset: log panels say "logs not configured" |
| `PORTAL_EDIT_AUTH` | `off` | `on` asks for a password to change the layout (see [Security](#security)) |
| `PORTAL_EDIT_USER` | `admin` | user name for that password |
| `PORTAL_EDIT_HASH` | | bcrypt hash of the password, in single quotes |

### `config/seed.json`

This file holds the defaults for the page. The saved layout is merged with it on every load:
services that are new to the seed go into their group's column, services removed from the
seed disappear from the page, and everything else (order, renames, hidden links, custom
links, panels) is whatever was last saved in the page.

```jsonc
{
  "v": 1,
  "settings": {
    "title": "homelab",            // header and tab title
    "favicon": "",                 // tab icon URL; empty = the built-in ~/ mark (site/favicon.svg)
    "probe_job": "probe_https",    // blackbox job for health glyphs; "" turns probes off
    "default_group": "apps"        // column for services without a group
  },
  "columns": [                     // the starting columns. tone: teal | yellow | pink | purple
    { "id": "apps", "title": "apps", "tone": "teal" }
  ],
  "services": [
    {
      "id": "nas.example.lan",     // stable id (defaults to the url). Changing it loses the link's placement
      "name": "NAS",
      "url": "https://nas.example.lan/",
      "group": "apps",             // a column id
      "mono": "ns",                // two-letter monogram (default: from the name)
      "probed": true               // false = "not monitored" instead of a health glyph
    }
  ],
  "panels": [ ... ],               // panels of a fresh layout
  "presets": [ ... ]               // the panel editor's preset menu
}
```

`columns`, `panels` and `presets` only matter for a **fresh** layout, or after
**layout → reset to defaults** in the page. After that, the page owns them. The shipped
panels and presets assume [node_exporter](https://github.com/prometheus/node_exporter). A few
presets assume cAdvisor, smartctl_exporter, the NUT exporter, or Caddy metrics. Delete the
ones you don't have.

The tab icon is `site/favicon.svg`, the header's `~/` mark on a dark tile so it shows on
light and dark tabs. To use your own, set `settings.favicon` to any URL the browser can
load: a path under `site/`, another host, or a `data:` URL. Browsers cache icons hard, so a
change may only show after a reload or a new tab.

### Health glyphs (optional)

A link's glyph is `probe_success{job="<probe_job>"}` for the probe whose `instance` label is
the link's URL (or its hostname). Probes that take longer than 2 s show as *slow*. A typical
Prometheus scrape config looks like this:

```yaml
- job_name: probe_https
  metrics_path: /probe
  params: { module: [http_2xx] }
  static_configs:
    - targets: [https://nas.example.lan/, https://grafana.example.lan/]
  relabel_configs:
    - { source_labels: [__address__], target_label: __param_target }
    - { source_labels: [__param_target], target_label: instance }
    - { target_label: __address__, replacement: blackbox:9115 }
```

The **checks** panel rolls up every probe in that job, optionally filtered by a regex. If
you don't run blackbox, set `"probe_job": ""` and remove the `checks` panel.

### Alerts strip

A line under the header that only appears while something is wrong. Set it in `settings`:

```jsonc
"settings": {
  "alert_query": "count(up == 0)",                    // shown while this sums to more than 0
  "alert_url": "https://grafana.example.lan/alerting/list",  // optional: the strip links here
  "alert_text": "{n} targets down"                    // optional; default "{n} alerts firing"
}
```

Any PromQL that counts problems works, e.g. `sum(ALERTS{alertstate="firing"})` if Prometheus
evaluates alert rules, or a firing-alerts gauge from Grafana's own metrics. It's checked
every minute. If the query fails or Prometheus doesn't answer, the strip says "alerts
unknown" with the error, so it never looks like an all-clear.

### Link badges

A service can show one small live value next to its link: players online, download speed,
UPS battery, guest CPU. Add a `badge` to it in the seed:

```jsonc
{
  "id": "mc.example.lan", "name": "Minecraft", "url": "https://mc.example.lan/", "group": "apps",
  "badge": {
    "query": "sum(minecraft_players_online)",  // the first value it returns is shown
    "unit": "online",            // a panel unit ("%", "bytes/s", "°C", ...) or any word
    "decimals": 0,               // optional; default: auto
    "label": "players online"    // optional tooltip
  }
}
```

Every badge on the page is fetched in one Prometheus request each minute. If one query is
broken, the others still show and that badge shows `—` with the error as its tooltip. From
Docker labels, use `portal.badge.query`, `portal.badge.unit`, and so on. From Ansible, put
`badge` in a `portal_links` / `portal_services` entry, or set `portal_badge` on a host.

### Status panels

A status panel (`"kind": "status"`) shows one row per series of a PromQL query, each marked
ok, warn or bad by two thresholds, worst first. The header counts what isn't ok. Good uses
are scrape targets (`up`), guests up or down, backup age per host, a UPS on battery, and pool
health.

```jsonc
{
  "id": "targets",
  "kind": "status",
  "title": "scrape targets",
  "query": "min by (job) (up)",  // an instant vector; each series is a row
  "name_label": "job",           // the row name. Default: instance, then job
  "worse": "below",              // "below": bad when value < bad. "above": bad when value > bad
  "warn": "",                    // optional; "" skips it
  "bad": 1,
  "unit": "",                    // same units as metric panels ("bytes", "duration", "%", ...)
  "decimals": 0,
  "rows": 8,                     // at most this many rows; fewer if the panel is short
  "w": 0.25, "h": 32, "refresh": 60
}
```

Rows that don't fit are summed up in a last `+n more` row. Since the worst rows come first,
the hidden ones are never worse than the ones shown. In the page, **…** → type **status**
gives the same fields, and the query hint lists the labels you can name rows by.

### Log panels

A log panel (`"kind": "logs"`) shows recent lines from Loki, newest first, and polls for new
ones every few seconds. Each stream is a LogQL query and becomes a tab. A row is the time, a
short source (a label such as `appname`, `unit` or `hostname`) and the line, cut to one row;
click a row for the whole line. Level words (error, fail, warn, …) are colored. The box at
the top filters the lines in the browser. While the pointer is over the panel it holds still
and counts what arrived ("paused · 3 new").

```jsonc
{
  "id": "logs",
  "kind": "logs",
  "title": "logs",            // shown when there is one stream; tabs otherwise
  "place": "links",           // "links": next to the link columns (below). "panels": in the panel grid
  "h": 44, "refresh": 10,     // height in grid rows (8px each), seconds between polls
  "streams": [
    {
      "label": "errors",                                            // the tab name
      "query": "{job=\"syslog\"} |~ \"(?i)error|fail\"",            // a log query, not a metric query
      "limit": 50,                                                  // lines kept; at most 200
      "source": ""                                                  // label shown per line; "" = appname, unit, container, hostname or job
    },
    { "label": "backups", "query": "{unit=\"pvescheduler.service\"} |= \"Backup\"", "source": "unit" }
  ]
}
```

With `"place": "links"` the panel sits in the grid of link columns and takes the cells the
last row leaves empty: with four columns, the two next to the fourth. If the last row is
full it gets a row of its own. Its width follows from that, and its height is `h`. With
`"place": "panels"` it's an ordinary panel you can drag and resize. In the page, **…** →
type **logs** gives the same fields, and the query hint lists the labels a stream has.

The first fetch looks back 24 hours; later ones ask only for lines newer than the newest one
shown (with a two-minute overlap for lines that arrive late). LogQL `line_format` works for
making terse lines readable, e.g. firewall blocks from OPNsense's `filterlog`:

```logql
{appname="filterlog"} |= ",block," | pattern "<_>,<_>,<_>,<_>,<iface>,<_>,<action>,<dir>,<_>,<_>,<_>,<_>,<_>,<_>,<_>,<_>,<proto>,<_>,<src>,<dst>,<sport>,<dport>,<_>" | line_format "{{.action}} {{.dir}} {{.iface}} {{.proto}} {{.src}}:{{.sport}} -> {{.dst}}:{{.dport}}"
```

The page has no login, so anyone who can open it sees these lines. Keep the queries to what
is fine on a start page; logs often hold user names and addresses.

Caddy forwards only `GET /loki/api/v1/query_range` to `LOKI_URL`, the same way `/prom` is
limited. Loki usually has no auth of its own, so this adds no access that the LAN didn't
already have.

### Reaching Prometheus

Panels query Prometheus through the portal's own origin (`/prom`), so there's no CORS setup
and Prometheus doesn't have to be reachable from browsers. Only the two read-only query
endpoints are forwarded. You can point the portal at Prometheus in two ways:

- **By address:** `PROMETHEUS_URL=http://192.168.1.10:9090` in `.env`.
- **Same Docker host:** join Prometheus' network with a `compose.override.yml` (gitignored):

  ```yaml
  services:
    web:
      networks: [default, monitoring]
  networks:
    monitoring:
      external: true
      name: monitoring_default     # `docker network ls` shows the real name
  ```
  Then set `PROMETHEUS_URL=http://<prometheus container or service name>:9090`.

## Automatic links

You can have links appear and disappear with your infrastructure, the way they do when the
seed is generated from a config-management inventory. There are two ways to do this, and
you can use them together.

### Option A: Docker label discovery

The `discover` sidecar reads `config/seed.json`, adds a link for every container that has a
URL, and writes the result to a volume that Caddy serves as `/seed.json`. It refreshes every
30 s.

```bash
docker compose --profile discovery up -d
```

Containers are picked up from the labels you probably already have:

| Label | Effect |
|---|---|
| `traefik.http.routers.<r>.rule=Host(\`app.example.lan\`)` | URL `https://app.example.lan/` |
| `caddy=app.example.lan` (caddy-docker-proxy) | URL `https://app.example.lan/` |
| `portal.url=https://app.example.lan/` | explicit URL (overrides the above) |
| `portal.name=Gitea` | display name (default: the compose service name) |
| `portal.group=apps` | column id (default: `settings.default_group`) |
| `portal.mono=gt` | monogram |
| `portal.probed=false` | no health glyph |
| `portal.badge.query=...` | a [link badge](#link-badges) (plus `.unit`, `.decimals`, `.label`) |
| `portal.enable=false` | leave this container off the page |

For example, in another stack's compose file:

```yaml
services:
  gitea:
    image: gitea/gitea
    labels:
      portal.url: https://git.example.lan/
      portal.name: Gitea
      portal.group: apps
```

Notes:

- Stopped containers stay listed, and their probe will show them as down. Set
  `DISCOVER_INCLUDE_STOPPED=false` to hide them. Be aware that a link which disappears and
  comes back is re-added at the bottom of its column.
- `DISCOVER_REQUIRE_LABEL=true` only lists containers that have at least one `portal.*`
  label, so proxy labels alone aren't enough.
- `DISCOVER_SCHEME=http` if your proxy-label URLs aren't HTTPS.
- Services in `config/seed.json` take precedence over discovered ones with the same id.
- The sidecar mounts the Docker socket read-only and runs with no network. Read-only access
  to the socket still exposes everything about your containers, including their environment
  variables. If that bothers you, run
  [docker-socket-proxy](https://github.com/Tecnativa/docker-socket-proxy) with
  `CONTAINERS=1`, set `DOCKER_HOST=tcp://socket-proxy:2375`, drop the socket mount, and swap
  `network_mode: none` for a network that reaches the proxy.
- To go back to the static file, run `docker compose --profile discovery down` and then
  `docker volume rm portal_seed`. Otherwise the last generated seed keeps being served.
- To debug, run
  `docker compose run --rm -e DISCOVER_ONCE=true discover` (it prints what it found and exits).

### Option B: Ansible (static or dynamic inventory)

`examples/ansible/seed.json.j2` renders `config/seed.json` from your inventory. Every host
with a `portal_url` or a `portal_links` hostvar becomes a link, plus a `portal_services` list
for links that aren't hosts. With a dynamic inventory plugin (Proxmox, NetBox, cloud
providers...), new hosts show up as soon as the inventory sees them. Settings, columns,
panels and presets come from the repo's `config/seed.json`, or from a `portal_base` variable.

```yaml
# host_vars/nas.yml
portal_url: https://nas.example.lan/
portal_name: NAS
portal_group: apps

# host_vars/docker1.yml: several links on one host
portal_links:
  - { name: Jellyfin, url: "https://jellyfin.example.lan/", group: apps, mono: jf }
```

With the Proxmox plugin, for example, you can set them from metadata:

```yaml
# inventory/proxmox.yml
plugin: community.general.proxmox
compose:
  portal_url: "'https://' ~ proxmox_name ~ '.example.lan/'"
```

`examples/ansible/deploy-portal.yml` checks the repo out on the Docker host, renders
the seed, and starts the stack. Run it from cron or CI to keep the page in sync:

```bash
ansible-galaxy collection install community.docker
ansible-playbook -i inventory examples/ansible/deploy-portal.yml -e portal_host=docker1
```

There's a larger set of example variables in `examples/ansible/group_vars-example.yml`.

## TLS

The simplest setup is to put the portal behind the reverse proxy you already have, pointing
it at `http://<docker-host>:8080`. Keep the `Host` header intact, which every common proxy
does by default. The API compares the `Origin` header against `Host` to refuse cross-site
writes.

You can also have Caddy terminate TLS itself. Set `PORTAL_ADDRESS=portal.example.com` and
publish 80/443 in `compose.override.yml`:

```yaml
services:
  web:
    ports: !override ["80:80", "443:443"]
```

For a LAN-only name, use `PORTAL_ADDRESS=portal.lan` and add `tls internal` to the site block
in `Caddyfile`. Caddy then uses its own CA, which you need to trust on your devices.

## Using the page

- A column header's **+** (on hover) adds a link. Drag links between columns. Each row's
  **…** renames it, changes its monogram, moves it, hides it, or deletes it (custom links).
- **hidden · n** (or `h`) restores hidden links. Clicking a column title edits the column,
  and **+ column** adds one.
- Panels: **+** adds one, **…** opens the editor (live preview, presets, PromQL, units,
  history chart, baseline, change over the window, color, size, refresh, several rotating
  slides). Drag a panel to reorder it, or drag its bottom-right corner to resize. Resizing
  snaps to **layout → grid**.
- **edit | locked** locks the layout for every browser.
- **layout** exports, imports, or resets the layout. The export doubles as a backup.
- `/` searches, `enter` opens the first match, `t` toggles the theme. The theme is set per
  browser.

## Operations

```bash
docker compose logs -f api                                  # request log
curl -s localhost:8080/api/state | head -c 300; echo        # the saved layout
curl -s 'localhost:8080/prom/api/v1/query?query=up' | head -c 200; echo
curl -s 'localhost:8080/loki/api/v1/query_range?query=%7Bjob%3D~%22.%2B%22%7D&limit=1' | head -c 200; echo
```

- **Backups:** the `state` volume (`state.json`) is the only thing worth keeping:
  `docker compose cp api:/data/state.json ./state-backup.json`.
- **Undo a bad save:** `state.json.bak` in the same volume is the previous version:
  `docker compose exec api cp /data/state.json.bak /data/state.json`.
- **Updating:** `git pull && docker compose up -d`. A changed `api/server.py` is picked up
  with `docker compose kill -s HUP api`, and page changes are live right away.
- **Concurrent edits:** saves are conditional (ETag). If another browser saved in between,
  the page loads that version instead of overwriting it, and says so in the footer.
- **Prometheus down:** panels, status rows and link badges keep their last good values,
  faded, with "▲ stale since 14:02" (the error is in its tooltip). Health glyphs turn to
  ○ with the same tooltip, and the alerts strip says "alerts unknown". A page opened while
  Prometheus is down has no old values to show, so it shows the error instead. Log panels do
  the same when Loki stops answering: the lines stay, faded, under "▲ stale since 14:02".
- **Offline:** if the API is unreachable, the page shows the browser's last copy and retries
  the save every 15 s.

## Security

By default the page and API have **no authentication**. Anyone who can reach the port can
change the layout, and can run read-only PromQL queries against your Prometheus (and LogQL
queries against Loki, if `LOKI_URL` is set). Keep it on
your LAN or VPN, or put auth in front of it (your proxy's SSO, for example).

To keep the page open but protect the layout, turn on the edit password:

```bash
docker compose run --rm --no-deps web caddy hash-password    # type the password twice
```

```bash
# .env
PORTAL_EDIT_AUTH=on
PORTAL_EDIT_HASH='$2a$14$...'      # the printed hash, in single quotes
```

Then run `docker compose up -d`. Viewing and the metric panels need nothing. Every change to
the layout (including the **edit | locked** switch and imports) makes the browser ask for the
password once per session. A cancelled prompt leaves "not saved · needs the edit password" in
the footer. `PORTAL_EDIT_AUTH=on` with no hash stops Caddy from starting, so a missing hash
can't silently leave the layout open.
Everything in `site/` and `seed.json` is visible to whoever can open the page, so don't put
secrets there.

## Credits

The fonts in `site/ds/fonts` are Geist (Vercel) and Obel Mono, both under the SIL Open Font
License 1.1. Their license files are next to them.
