#!/usr/bin/env python3
"""Portal discovery: builds seed.json from config/seed.json plus your Docker containers.

Every INTERVAL seconds it lists the containers on the Docker host (running and stopped)
and turns each one that has a URL into a link on the portal. Where the URL comes from,
first match wins:

  portal.url=https://git.example.lan/          explicit
  traefik.http.routers.<r>.rule=Host(`git.example.lan`)   Traefik labels
  caddy=git.example.lan                        caddy-docker-proxy labels (caddy, caddy_0, ...)

Other labels (all optional):

  portal.enable=false    leave this container off the page
  portal.name=Gitea      display name (default: the compose service or container name)
  portal.group=apps      column id from seed.json "columns" (default: settings.default_group)
  portal.mono=gt         two-letter monogram
  portal.probed=false    don't look for a blackbox probe (shows "not monitored")
  portal.badge.query=... a PromQL query whose value is shown next to the link
  portal.badge.unit=°C   its unit (as in metric panels); also .decimals and .label (tooltip)

With DISCOVER_REQUIRE_LABEL=true only containers with at least one portal.* label are
considered (proxy labels alone are not enough).

Services listed in config/seed.json are always kept and win over a discovered service
with the same id. The output is written atomically and only when it changes, so the
page (which re-reads seed.json on every load) picks up new containers on the next refresh.

Environment:
  DOCKER_HOST            unix:///var/run/docker.sock (default) or tcp://host:port
                         (e.g. a docker-socket-proxy with CONTAINERS=1)
  SEED_BASE              /config/seed.json
  SEED_OUT               /out/seed.json
  DISCOVER_INTERVAL      30 (seconds)
  DISCOVER_LABEL_PREFIX  portal
  DISCOVER_INCLUDE_STOPPED  true  (keep links of stopped containers; they show as down)
  DISCOVER_REQUIRE_LABEL false
  DISCOVER_SCHEME        https (for URLs taken from proxy labels)
  DISCOVER_ONCE          false (true: write once and exit, handy for testing)

Standard library only.
"""
import http.client
import json
import os
import re
import signal
import socket
import sys
import tempfile
import time
from urllib.parse import urlsplit


def env_bool(name, default):
    v = os.environ.get(name)
    return default if v is None else v.strip().lower() in ("1", "true", "yes", "on")


DOCKER_HOST = os.environ.get("DOCKER_HOST", "unix:///var/run/docker.sock")
SEED_BASE = os.environ.get("SEED_BASE", "/config/seed.json")
SEED_OUT = os.environ.get("SEED_OUT", "/out/seed.json")
INTERVAL = max(5, int(os.environ.get("DISCOVER_INTERVAL", "30")))
PREFIX = os.environ.get("DISCOVER_LABEL_PREFIX", "portal").rstrip(".")
INCLUDE_STOPPED = env_bool("DISCOVER_INCLUDE_STOPPED", True)
REQUIRE_LABEL = env_bool("DISCOVER_REQUIRE_LABEL", False)
SCHEME = os.environ.get("DISCOVER_SCHEME", "https").rstrip(":/")
ONCE = env_bool("DISCOVER_ONCE", False)

HOST_RULE = re.compile(r"Host\(\s*`([^`]+)`")


def log(msg):
    sys.stderr.write("discover: %s\n" % msg)


class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, path, timeout=10):
        super().__init__("localhost", timeout=timeout)
        self.unix_path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.unix_path)


def docker_get(path):
    u = urlsplit(DOCKER_HOST)
    if u.scheme == "unix":
        conn = UnixHTTPConnection(u.path)
    elif u.scheme in ("tcp", "http"):
        conn = http.client.HTTPConnection(u.hostname, u.port or 2375, timeout=10)
    else:
        raise SystemExit("DOCKER_HOST must be unix:// or tcp://, got %r" % DOCKER_HOST)
    try:
        conn.request("GET", path)
        r = conn.getresponse()
        body = r.read()
        if r.status != 200:
            raise RuntimeError("docker %s: http %d %s" % (path, r.status, body[:200]))
        return json.loads(body)
    finally:
        conn.close()


def label_url(labels):
    """The container's URL: portal.url, else a Traefik Host rule, else a caddy label."""
    explicit = labels.get(PREFIX + ".url", "").strip()
    if explicit:
        return explicit if "://" in explicit else "%s://%s" % (SCHEME, explicit)
    for k in sorted(labels):
        if k.startswith("traefik.http.routers.") and k.endswith(".rule"):
            m = HOST_RULE.search(labels[k])
            if m:
                return "%s://%s/" % (SCHEME, m.group(1))
    for k in sorted(labels):
        if k == "caddy" or re.fullmatch(r"caddy_\d+", k):
            first = labels[k].replace(",", " ").split()
            if first and not first[0].startswith(("(", ":")):
                host = first[0].split("://", 1)[-1].rstrip("/")
                if host and "*" not in host:
                    return "%s://%s/" % (SCHEME, host)
    return None


def service_id(url):
    u = urlsplit(url)
    path = u.path.rstrip("/")
    return (u.netloc + path) or url


def label_badge(labels):
    """A link badge from portal.badge.query (+ .unit, .decimals, .label), or None."""
    p = PREFIX + ".badge."
    query = labels.get(p + "query", "").strip()
    if not query:
        return None
    badge = {"query": query}
    for k in ("unit", "label"):
        if labels.get(p + k):
            badge[k] = labels[p + k]
    dec = labels.get(p + "decimals", "").strip()
    if dec.isdigit():
        badge["decimals"] = int(dec)
    return badge


def discover(default_group):
    q = "/containers/json?all=%s" % ("1" if INCLUDE_STOPPED else "0")
    found = []
    for c in docker_get(q):
        labels = c.get("Labels") or {}
        cname = (c.get("Names") or ["/?"])[0].lstrip("/")
        if labels.get(PREFIX + ".enable", "").strip().lower() == "false":
            continue
        if REQUIRE_LABEL and not any(k.startswith(PREFIX + ".") for k in labels):
            continue
        url = label_url(labels)
        if not url:
            continue
        name = labels.get(PREFIX + ".name") or labels.get("com.docker.compose.service") or cname
        svc = {
            "id": labels.get(PREFIX + ".id") or service_id(url),
            "name": name,
            "mono": labels.get(PREFIX + ".mono", ""),
            "url": url,
            "group": labels.get(PREFIX + ".group") or default_group,
            "source": "docker: " + cname,
        }
        if labels.get(PREFIX + ".probed", "").strip().lower() == "false":
            svc["probed"] = False
        badge = label_badge(labels)
        if badge:
            svc["badge"] = badge
        found.append(svc)
    found.sort(key=lambda s: (s["group"], s["name"].lower()))
    return found


def load_base():
    try:
        with open(SEED_BASE, encoding="utf-8") as f:
            base = json.load(f)
    except FileNotFoundError:
        log("%s not found, starting from an empty seed" % SEED_BASE)
        base = {}
    base.setdefault("v", 1)
    base.setdefault("columns", [{"id": "apps", "title": "apps", "tone": "teal"}])
    base.setdefault("services", [])
    return base


def build():
    base = load_base()
    settings = base.get("settings") or {}
    default_group = settings.get("default_group") or base["columns"][0]["id"]
    services = list(base["services"])
    seen = {s.get("id") or s.get("url") for s in services}
    for s in discover(default_group):
        if ONCE:
            log("found %s -> %s (column %s)" % (s["source"], s["url"], s["group"]))
        if s["id"] not in seen:
            seen.add(s["id"])
            services.append(s)
    base["services"] = services
    return base


def write_if_changed(doc):
    body = (json.dumps(doc, indent=2, ensure_ascii=False) + "\n").encode()
    try:
        with open(SEED_OUT, "rb") as f:
            if f.read() == body:
                return False
    except FileNotFoundError:
        pass
    d = os.path.dirname(SEED_OUT) or "."
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".tmp-")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(body)
        os.chmod(tmp, 0o644)
        os.replace(tmp, SEED_OUT)
    except BaseException:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
        raise
    return True


def main():
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    log("watching %s every %ds, writing %s" % (DOCKER_HOST, INTERVAL, SEED_OUT))
    while True:
        try:
            doc = build()
            if write_if_changed(doc):
                log("wrote %d services" % len(doc["services"]))
        except Exception as e:  # keep the last good seed.json and try again
            log("error: %s" % e)
            if ONCE:
                sys.exit(1)
        if ONCE:
            return
        time.sleep(INTERVAL)


if __name__ == "__main__":
    main()
