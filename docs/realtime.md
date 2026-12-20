# Realtime server and reverse proxy

Pile runs the Next.js request handler and the `/api/realtime` WebSocket endpoint in the same Node process. Start development with `npm run dev` (or `npm run dev:lan`) and production with `npm start`. The Docker image uses the same `server.mjs` entry point. Development HMR remains on the Next.js upgrade path.

Online presence is kept in process memory. Run one application process for each deployment until presence and broadcast state are moved to a shared service.

When TLS terminates at Nginx, forward the HTTP/1.1 upgrade and the original host and protocol. Browsers automatically use `wss` when the page is served over HTTPS.

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name pile.example.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 75s;
    }
}
```

The 75-second proxy read timeout is longer than the server's 30-second WebSocket heartbeat. Keep the original `Host` and set `X-Forwarded-Proto` to the browser-facing scheme so the server can validate same-origin upgrades behind TLS termination.
