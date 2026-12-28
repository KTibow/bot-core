# Forwarding

Puts a server running on this machine on the internet for a while: a demo to play with, a page to drop files into. For something
that should stay up, deploy it properly instead.

## Two ways

**cloudflared**, the usual choice. https, no open port, and your IP address stays hidden. No account needed:

```sh
cloudflared tunnel --url http://localhost:41873
```

The address is new each time. No server-sent events, 200 requests at once
([limits](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)). `--allowed-mail ann@example.com` lets in only that person.

**UPnP**, when cloudflared's limits are in the way, or it isn't http. Your router forwards a port straight here, TCP:

```sh
node upnp.ts 41873        # or: node upnp.ts 41873 30, for 30 minutes (120 unless given)
```

It holds the port open until the time is up or it's stopped, and if it dies the router closes the port within two minutes. In code:
`openPort(port)`, which does UDP too, then `close()`. Listen on `0.0.0.0`, on a random high port. The link shows your IP
address, so give it only to people who may have that, and it's plain http, so browsers block the camera, clipboard and whatever else needs https.

## The server

Write it for the job at hand. It runs inside your network and strangers' scanners will find it, so:

- **Only people with the link get in.** Put a long random token in the link, trade it for a cookie on the first visit, and answer
  everything else with an empty 404, websockets too.
- **Expose only what you mean to.** Serve one folder made for this, with no way out of it (`..`, symlinks, dotfiles). Never
  forward to a dev server: many will read out any file on the machine. Serve a build, or put your own server in front.
- **Uploads are hostile.** Cap each file and the total, choose the file names yourself, never overwrite, never serve them back or run them.
- **Nothing a visitor sends may reach a shell, a key, or another address on the network.**
- **Open the link yourself before handing it out, and close it when they're done** instead of waiting for the time to run out.
