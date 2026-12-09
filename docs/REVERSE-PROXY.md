# Reverse proxy (nginx + TLS)

The GUI backend binds `127.0.0.1:51823` by default and has no
TLS — reach it on localhost, inside the WireGuard tunnel, or
through a reverse proxy that adds TLS. Never expose port 51823
publicly.

This follows the nginx vhost standard used on the host (see the
`portainer` proxy vhost): one file per domain in
`/etc/nginx/sites-available/<domain>.conf`, a per-vhost
directory `/var/www/<domain_underscored>/` with `logs/`, and
certificates from certbot with the shared webroot
`/var/www/letsencrypt/`.

Replace `wg.example.com` with your own domain everywhere below
(the directory name is the domain with `.` replaced by `_`:
`wg_example_com`).

## 1. Tell the backend it sits behind a proxy

In the GUI under **Settings** (superadmin), or in
`installer.conf`:

```ini
TRUST_PROXY=yes
APP_URL=https://wg.example.com
```

- `TRUST_PROXY=yes` makes Express trust the `X-Forwarded-*`
  headers from nginx, so the GUI sees the real client IP
  (default `no`; changing it needs a backend restart — the
  Settings page reports the restart and offers a confirmed
  "Apply restart" action).
- `APP_URL` is the public URL the GUI is reachable at; it is
  the basis for links shown to users (e.g. password-reset
  e-mails). It takes effect immediately.

Then restart the backend (only needed for `TRUST_PROXY`):

```sh
sudo systemctl restart wireguard-gui
```

Keep `GUI_BIND=127.0.0.1` — the backend must never listen on a
public interface. The proxy runs on the same host and reaches
it on localhost.

## 2. Create the per-vhost directory

Proxy-only vhosts have `logs/` only (full sites also have
`files/` and `htmldocs/`):

```sh
sudo mkdir -p /var/www/wg_example_com/logs
```

## 3. nginx site — HTTP block first

`/etc/nginx/sites-available/wg.example.com.conf`:

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name wg.example.com;

    location /.well-known/acme-challenge/ {
        root /var/www/letsencrypt;
    }

    location / {
        return 301 https://$host$request_uri;
    }
}
```

Enable it and reload — the certificate does not exist yet, so
the HTTPS block comes only after step 4:

```sh
sudo ln -s /etc/nginx/sites-available/wg.example.com.conf /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx
```

## 4. Certificate (certbot, webroot)

```sh
sudo certbot certonly --webroot -w /var/www/letsencrypt -d wg.example.com
```

The shared webroot is `/var/www/letsencrypt/` (it holds the
`.well-known/` challenge directory) — never use `/var/www/html`
as the webroot. `certbot renew` runs automatically (systemd
timer); manual certificates need their own renewal step.

### If you used `certbot --nginx` instead

`certbot --nginx -d wg.example.com` also works and writes the
certificate into the vhost itself — but it rewrites the file
away from the standard above:

- it adds an `if ($host = wg.example.com) { return 301 https://$host$request_uri; } # managed by Certbot`
  redirect at the top of the HTTP block, duplicating the plain
  `return 301` below it;
- it comments out the `ssl_certificate` /
  `ssl_certificate_key` lines in the standard position and
  appends the real ones at the end of the HTTPS block, each
  with a `# managed by Certbot` comment.

To normalize back to the standard shown here, delete the
`if (...) { ... } # managed by Certbot` redirect (keep the plain
`return 301`), move the `ssl_certificate` lines back to the
position after the log lines, and delete the `# managed by
Certbot` comments. Then `nginx -t` and reload.

`certbot renew` never touches the vhost; only re-running
`certbot --nginx -d <domain>` would re-add its bits — use
`certonly --webroot` for future changes.

## 5. Add the HTTPS block

Append to the same file
(`/etc/nginx/sites-available/wg.example.com.conf`):

```nginx
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    http2 on;
    server_name wg.example.com;

    access_log /var/www/wg_example_com/logs/access.log;
    error_log /var/www/wg_example_com/logs/error.log;

    ssl_certificate /etc/letsencrypt/live/wg.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/wg.example.com/privkey.pem;

    include /etc/nginx/snippets/global-error-location.conf;

    client_max_body_size 0;

    location / {
        proxy_pass http://127.0.0.1:51823;
        proxy_intercept_errors on;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_buffering off;
    }
}
```

Notes on the template (all from the host standard):

- `include /etc/nginx/snippets/global-error-location.conf;`
  is the nginx error-pages mechanism — the error pages
  themselves live in `/var/www/nginx-errors/`
  (`403/404/500/502/503.html`) and are served when the
  backend answers with an error (`proxy_intercept_errors on`).
- The `Upgrade` / `Connection "upgrade"` headers come from
  the standard template; the GUI itself is plain HTTP +
  `fetch` and needs no WebSocket.
- `client_max_body_size 0` means no upload limit;
  `proxy_read_timeout` / `proxy_send_timeout 3600s` and
  `proxy_buffering off` are the host defaults for proxy
  vhosts.

Then test and reload:

```sh
sudo nginx -t
sudo systemctl reload nginx
```

## 6. Verify

```sh
curl -s -o /dev/null -w "%{http_code}\n" https://wg.example.com/
```

Expect `200` — the login page. Then log in as usual
(`superadmin` on first setup; see `docs/GUI.md`).

## Security notes

- Port `51823` stays bound to `127.0.0.1` and is never
  exposed; only `80` (redirect + ACME challenge) and `443`
  (proxy) are public.
- `TRUST_PROXY=yes` trusts the `X-Forwarded-*` headers — only
  correct because nginx on the same host is the single entry
  point in front of the backend. Do not set it when the
  backend is reachable directly.
- The GUI login is the only gate in front of the dashboard:
  use a strong superadmin password and change the default
  (`superadmin`) on first login.
