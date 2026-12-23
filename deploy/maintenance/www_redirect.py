"""Explicit, one-host www migration. Run with the existing release lock held."""
import http.client
import os
from pathlib import Path
import re
import ssl
import time

from maintenance import IMAGE, IMAGE_ID, Maintenance, atomic, docker, inspect, require

HOST = "www.w2w.space"
ORIGIN = "https://w2w.space"
NAME = "w2w-www-redirect"
LABEL = "space.w2w.www-redirect"
LOCATION = b"""# W2W www redirect v1. The proxy handles HTTP-01 in a more specific location.
location / {
    access_log off;
    add_header Cache-Control "no-store" always;
    add_header Referrer-Policy "no-referrer" always;
    return 308 https://w2w.space$request_uri;
}
"""
# The proxy returns the redirect itself, so it need not log a private share URL.
# Keep the identical rule on the unprivileged upstream if that override is lost.
CONFIG = """pid /tmp/nginx.pid;
error_log /dev/stderr warn;
events { worker_connections 64; }
http {
    access_log off;
    client_body_temp_path /tmp/client;
    proxy_temp_path /tmp/proxy;
    fastcgi_temp_path /tmp/fastcgi;
    uwsgi_temp_path /tmp/uwsgi;
    scgi_temp_path /tmp/scgi;
    server {
        listen 8080;
""" + LOCATION.decode() + "    }\n}\n"


def start(network, host=HOST, name=NAME, labels=(), challenge="true"):
    return docker("run", "-d", "--pull", "never", "--name", name,
                  "--network", network, "--label", LABEL + "=v1", *labels,
                  "--read-only", "--user", "101:101", "--cap-drop", "ALL",
                  "--security-opt", "no-new-privileges", "--tmpfs", "/tmp:rw,noexec,nosuid,size=8m",
                  "--restart", "unless-stopped", "--expose", "8080", "--no-healthcheck",
                  "--env", "VIRTUAL_HOST=" + host, "--env", "VIRTUAL_PORT=8080",
                  "--env", "LETSENCRYPT_HOST=" + host, "--env", "CERT_NAME=" + host,
                  "--env", "HTTPS_METHOD=noredirect", "--env", "ACME_HTTP_CHALLENGE_LOCATION=" + challenge,
                  "--entrypoint", "sh", IMAGE, "-c",
                  """printf '%s' "$1" > /tmp/nginx.conf && exec nginx -c /tmp/nginx.conf -g 'daemon off;'""",
                  "www-redirect", CONFIG)


def check_owners():
    # Do not add a second upstream or cause a certificate to be shared.
    for name in docker("ps", "-aq", "--no-trunc").splitlines():
        item = inspect(name)
        require(item, "Container inventory changed during www preflight")
        env = item["env"]
        require(not env.get("VIRTUAL_HOST_MULTIPORTS"), "Review multiport routing before adding www")
        for key in ("VIRTUAL_HOST", "LETSENCRYPT_HOST", "ACME_HOST", "CERT_NAME"):
            for host in env.get(key, "").split(","):
                value = host.strip().lower().rstrip(".")
                require(value not in (HOST, "*.w2w.space", ".w2w.space") and not value.startswith("~"),
                        "Existing www route, wildcard or certificate owner needs review")


def challenge_mode(snippet):
    # Some older companions already provide the HTTP-01 location in vhost/default.
    # Adding it again in a combined HTTP/HTTPS server breaks nginx reloads.
    if not os.path.lexists(snippet):
        return "true"
    require(snippet.is_file() and not snippet.is_symlink(), "Unexpected default snippet")
    contents = re.sub(r"(?m)#.*$", "", snippet.read_text()).strip()
    if not contents:
        return "true"
    require(re.fullmatch(r"location\s+(?:\^~\s+)?/\.well-known/acme-challenge/\s*\{[^{}]*\}", contents)
            and re.search(r"\broot\s+/usr/share/nginx/html/?\s*;", contents)
            and not re.search(r"\b(?:proxy_pass|return|rewrite|include|if|alias)\b", contents),
            "Custom vhost/default needs review")
    return "legacy"


def preflight(args):
    require(args.host == "w2w.space" and args.https_port == 443 and not args.probe_address and not args.ca_file,
            "www migration requires production HTTPS")
    tool = Maintenance(args)
    tool.preflight()
    require(not os.path.lexists(tool.hook) and not tool.anchor(), "Maintenance still present")
    require(tool.app and tool.app["running"] and tool.app["env"].get("VIRTUAL_HOST") == args.host,
            "Unexpected primary app routing")
    tool.verify_public(args.revision)
    companion = inspect("nginx-proxy-acme")
    require(companion and companion["running"], "Expected the existing ACME companion")
    for dest, directory in (("/etc/nginx/certs", "certs"), ("/usr/share/nginx/html", "html")):
        for item in (companion, tool.proxy):
            require(any(m["Destination"] == dest and m["Type"] == "bind" and
                        Path(m["Source"]) == tool.work / directory and (item is tool.proxy or m["RW"])
                        for m in item["mounts"]), "Unexpected ACME/proxy bind mounts")
    require(not inspect(NAME), "Existing www service must be inspected separately")
    check_owners()
    require(not any((tool.work / "vhost").glob(HOST + "*")), "Existing www vhost files need review")
    require(not os.path.lexists(tool.work / "certs" / HOST) and not any((tool.work / "certs").glob(HOST + ".*")),
            "Existing www certificate files need review")
    require(not re.search(r"\bserver_name\s+[^;]*\bwww\.w2w\.space\b",
                          docker("exec", args.proxy, "cat", "/etc/nginx/conf.d/default.conf")),
            "Generated www server already exists")
    docker("exec", args.proxy, "nginx", "-t")
    return tool


def probe(tls, path):
    # Do not follow the redirect. Require a publicly trusted, hostname-valid leaf.
    connection = (http.client.HTTPSConnection(HOST, timeout=6, context=ssl.create_default_context())
                  if tls else http.client.HTTPConnection(HOST, timeout=6))
    try:
        connection.request("GET", path)
        response = connection.getresponse()
        require(response.status == 308 and response.getheader("Location") == ORIGIN + path and
                response.getheader("Cache-Control") == "no-store" and
                response.getheader("Referrer-Policy") == "no-referrer", "Unexpected www response")
    finally:
        connection.close()


def verify(tool, container_id):
    marker = "include /etc/nginx/vhost.d/" + HOST + "_location_override;"
    for _ in range(30):
        if marker in docker("exec", tool.args.proxy, "cat", "/etc/nginx/conf.d/default.conf"):
            docker("exec", tool.args.proxy, "nginx", "-t")
            tool.verify_public(tool.args.revision)
            break
        time.sleep(1)
    else:
        raise RuntimeError("www override missing")
    deadline = time.monotonic() + 300
    while True:
        try:
            probe(False, "/")
            probe(True, "/")
            break
        except (OSError, http.client.HTTPException, RuntimeError):
            if time.monotonic() >= deadline:
                raise RuntimeError("Timed out waiting for verified www TLS and redirects") from None
            time.sleep(5)
    for tls in (False, True):
        probe(tls, "/files/www-check?x=a%2Fb&x=2")
    current = inspect(NAME)
    require(current and current["id"] == container_id and current["running"] and
            current["image_id"] == IMAGE_ID and not current["ports"], "www service changed")
    require(inspect(tool.args.proxy)["id"] == tool.proxy["id"], "Proxy identity changed")
    docker("exec", tool.args.proxy, "nginx", "-t")
    tool.verify_public(tool.args.revision)


def install(args):
    tool = preflight(args)
    hook = tool.work / "vhost" / (HOST + "_location_override")
    challenge = challenge_mode(hook.parent / "default")
    atomic(hook, LOCATION, 0o644, exclusive=True)
    try:
        container_id = start(tool.network, challenge=challenge)
        require(re.fullmatch("[0-9a-f]{64}", container_id), "Uncertain www startup. Inspect before retry")
    except Exception:
        # Docker may have accepted a command even if the client timed out.
        # Keep the include intact until its exact ownership is known.
        raise RuntimeError("www launch unconfirmed. Inspect service and hook before retry") from None
    try:
        verify(tool, container_id)
    except Exception:
        # Remove only the service just created. Do not remove certificates or
        # any included file while a proxy config might still refer to it.
        current = inspect(NAME)
        require(current and current["id"] == container_id, "www service replaced. Manual inspection required")
        docker("rm", "-f", container_id)
        require(inspect(args.proxy)["id"] == tool.proxy["id"], "Proxy identity changed")
        tool.regenerate(enabled=False)
        config = docker("exec", args.proxy, "cat", "/etc/nginx/conf.d/default.conf")
        require(hook.name not in config and "server_name " + HOST + ";" not in config,
                "www service removed. Inspect remaining proxy references before removing the hook")
        require(not hook.is_symlink() and hook.read_bytes() == LOCATION, "www hook changed")
        hook.unlink()
        tool.verify_public(args.revision)
        raise
