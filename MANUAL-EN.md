# NFC One-Tap Chat Kit — Setup Manual (English)

A private, end-to-end encrypted chat room that opens when you tap an NFC tag.
No app, no account for the people you chat with, and no subscription.

**How it works, in one sentence:** you publish one small serverless app to your
own free Cloudflare account, write one link onto an NFC tag, and anyone who
taps that tag lands directly inside your room.

Only **one** person — the tag owner — needs a Cloudflare account. Everyone else
just taps.

---

## 0. Before you start (5 minutes)

| You need | Notes |
|---|---|
| A computer (Windows / macOS / Linux) | Used once, for setup only |
| Node.js 18 or newer | Free, from nodejs.org. Only needed when deploying from your computer |
| A free Cloudflare account | Sign up at dash.cloudflare.com. No card, no paid plan |
| A GitHub account | Only if you use the one-click Deploy button |
| An NFC-capable phone | iPhone XS / XR or newer, or any Android phone with NFC |
| An NFC tag | Any rewritable NTAG213 or NTAG215 |

You do **not** need: a domain name, a web host, a subscription, an Apple
Developer account, or an app from any store.

Messages are live only: both people must keep the room open at the same time to
exchange messages. Live messages are never stored, and closing the page loses
the conversation. The one exception is a note left while you are alone (see
"Notes for later").

---

## 1. Install Node.js (only for deploying from your computer)

Download the **LTS** version from <https://nodejs.org> and install it with the
default options. To check it worked, open a terminal and run:

```
node --version
```

Anything starting with `v18`, `v20`, `v22` or higher is fine.

> Skipping this step is the single most common cause of setup failure. The
> `deploy.cmd` script will tell you clearly if Node.js is missing.

---

## 2. Publish your node

### Easiest: the Deploy button (no Node.js needed)

**Deploy your own copy.** Fork the project to your GitHub account first, then
deploy the fork. If you deploy somebody else's repository, you get a node that
someone else can change.

1. Fork the repository on GitHub.
2. Open the setup page that came with the kit. It shows a one-time
   `CLAIM_TOKEN` (press **New key** for a different one). Copy it.
3. Click **Deploy to Cloudflare** (on the setup page or in the README of your
   fork). Sign in to Cloudflare and GitHub, and click **Authorize** when asked.
4. On the setup screen, paste the token into the `CLAIM_TOKEN` field. Leave
   every other field as it is and click **Deploy**.
5. When it finishes, Cloudflare shows a `*.workers.dev` address. Open it and
   paste the same token into the claim box. That is your chat node, now yours.

If Cloudflare asks you to choose a `workers.dev` name (new accounts only), pick
any name and continue.

> The claim key is what stops a stranger taking over a freshly published node.
> Without a `CLAIM_TOKEN` the node refuses to be claimed. The token is redeemed
> once and exchanged for a random owner key. If you deploy by hand rather than
> with the Deploy button or `deploy.cmd`, set `CLAIM_TOKEN` yourself. See "If you
> deployed by hand" below.

### Alternative: deploy from your computer

Unzip the kit anywhere — a normal folder such as `Documents\nfc-kit` is fine.
Avoid a path with unusual characters.

**Windows:** double-click **`deploy.cmd`**.

**macOS / Linux:** open a terminal in the kit folder and run:

```
npm install && npm run build && npx wrangler deploy
```

The script does five things: finds Node.js → installs dependencies → builds the
web app → generates a one-time owner token → publishes it to Cloudflare.

The first run opens a browser and asks you to log in to Cloudflare and click
**Allow**. This is Cloudflare's normal authorization step; it grants Wrangler
permission to deploy into *your* account.

**Brand-new Cloudflare account:** Cloudflare requires one `workers.dev`
subdomain before anything can be published to it. If your account does not have
one yet, the script stops once and tells you exactly where to click (Workers and
Pages → **Set up a subdomain**, free, one time). Pick any name, then double-click
`deploy.cmd` again. Nothing is left half-written.

When it finishes you will see:

```
YOUR NODE IS LIVE
https://your-node.your-subdomain.workers.dev

STEP 1 - open this link once to make the node yours:
https://your-node.your-subdomain.workers.dev/#claim=xxxxxxxxxxxxxxxxxxxxxxxx
```

The address is saved to `deployed-url.txt`, the claim link to `claim-link.txt`,
and the raw token to `claim-token.txt`.

> If the last line says the URL could not be read, open
> <https://dash.cloudflare.com> → **Workers and Pages** and copy the address
> from there. Your claim token is still in `claim-token.txt`.

---

## 3. Claim the node (do this immediately)

Open the **claim link** the deployer printed. It is opened automatically at the
end of `deploy.cmd`; otherwise open `claim-link.txt`.

Until you do this, **nobody can claim the node** — not even a stranger who
guesses the address. Claiming redeems the token: the server generates a fresh
random owner key and gives it to this browser once. The token itself stops
working and is no longer a valid owner credential.

**Back up the owner key** from Settings → Node administration → Backup on the
device you claimed from. It is the only way back in if you lose that browser.
`claim-token.txt` no longer works after the exchange.

### If you deployed by hand

`deploy.cmd` does this for you. If you ran `npx wrangler deploy` yourself, set
the variable first:

```
npx wrangler deploy --var "CLAIM_TOKEN=$(openssl rand -base64 24 | tr '+/' '-_' | tr -d '=')"
```

then open `https://<your-node>/#claim=<that token>` once. Alternatively set
`ALLOW_UNCLAIMED=1` to fall back to "the first visitor becomes the owner" —
only do that on a node nobody else can reach.

---

## 4. Make it yours

Open **Settings → Node administration**. This panel only appears on the device
that claimed the node (or on a device that opened an owner link).

Fill in **Your brand**:

| Field | What it changes |
|---|---|
| Product name | The title, the login heading and the share text |
| Tagline | The line under the heading |
| Footer text | The footer. Leave empty to hide it completely |
| Contact email | Where abuse reports and questions go |
| Privacy policy URL | Linked from the app |
| Terms URL | Linked from the app |

Changes apply immediately. You do **not** redeploy, and nothing written on a
tag has to change.

The same panel shows the node's **security key fingerprint**. Browsers remember
it and refuse to connect if it ever changes, so nobody can quietly swap your
node for a copy. If a genuine redeploy changes it, use **Trust this node again
on this device** on each device you own.

### Back up the owner file first

**Owner backup** lets you download the master seed and owner key as one
encrypted JSON file. Choose a passphrase of at least 8 characters and store the
file away from the device. The seed rebuilds every sticker link; without it you
must rewrite all stickers. The file is protected with PBKDF2-SHA-256 (600,000
rounds); backups made by earlier versions still open.

**On a new phone or after clearing the browser:** open your node and tap
**Node owner? Restore access** under the login form (it appears only on a claimed
node, on a device that is not yet the owner). Choose the backup file, enter the
passphrase, done. You can also copy an **owner link** (Settings → Owner
credential → Copy owner link) on a device that is already the owner, and
open it once on the new device. Treat that link like a password.

---

## 5. Create a tag and write it once

In **Settings → Node administration → NFC tags**, click **Create a tag**.

You get a link. The server never sees the secret half of it, but your browser
can rebuild it at any time from the master seed — even after a new phone or a
cleared browser, as long as you restored your encrypted owner backup.

```
https://your-node.your-subdomain.workers.dev/#t=AbCdEf12&k=xxxxxxxxxxxxxxxxxxxxxxxx
```

### Write it

**On Android in Chrome:** tap **Write to tag** in the app and hold the phone
against the tag. No other app is needed.

**Otherwise:** install **NFC Tools** (free, iOS and Android) — or any app that
writes NDEF records.

1. Open NFC Tools → **Write** → **Add a record** → **URL / URI**
2. Paste the link
3. Tap **Write**, then hold the phone against the tag until it confirms
4. Read the tag back with **Other → Read** to verify the URL is correct

There is also a **Show QR code** button, which is useful for a poster or a
counter where a tag is not practical.

Test it before you trust it: lock the phone, wake the screen, and tap the tag
against the **top edge** of the phone.

### Why you never have to rewrite it

The link carries a public tag id plus a secret tag key. The room name and
password are **derived in the browser** from that key and a day index the
server supplies. So:

- everyone who taps the tag on the same day lands in the same room;
- the next day is a fresh room, automatically;
- the server never sees the tag key, the room name, or the password.

Per tag you choose:

| Setting | Meaning |
|---|---|
| **New room every day** | The default. A fresh room each day |
| **New room every week** | A fresh room every 7 days |
| **One room, never rotates** | Classic behaviour: one permanent room |
| **How many days a room stays open** | Counted in rotation periods: `1` = the current period only (today for daily, this week for weekly). `0` = rooms never expire |
| **Turn off / Turn on** | Disable a tag without deleting it. Written links stop working while it is off |
| **Delete** | Remove the tag for good. Already-written links stop working |

The day boundary uses a **fixed UTC offset** (taken from the device you saved the
tag on) and can be shifted with a rollover hour, so a room does not split in the
middle of your working day. It is not a named timezone and does **not** follow
daylight saving: after the clocks change, the boundary and the opening hours
below sit one hour off from local time until you adjust them.

### Tag rules that decide whether this feels like magic or like a broken product

| Phone | What makes a tap work |
|---|---|
| iPhone XS / XR and newer | Screen must be **awake**. A sleeping iPhone will not read the tag. Hold it to the top edge, near the camera |
| Android | NFC **enabled** in settings, screen **unlocked** |
| Any phone | Thick metal cases and magnetic mounts block the signal. Remove the case when testing |
| Any phone | The tag must contain a **URL / URI** NDEF record. A raw serial number does nothing |

---

## 5a. Table bottle and opening hours

Guests see **Settings → Table bottle** when they arrive through a tag. The
note is encrypted on their device with the tag key; your Worker stores only
ciphertext, for at most 72 hours. To read a note, open the sticker link in your
own browser and choose Settings → Table bottle → Pick one up. There is no
central inbox in the admin panel. The Worker and Cloudflare cannot read them, so there is
no automatic keyword filtering — use the four controls in the admin panel
(delete one, ban a device hash, pause this table, disable this tag) and opt-in
reports.

In a tag row you can set **opening and closing times** (fixed UTC offset, no automatic daylight saving).
Leave both blank for 24/7. Outside those hours a tap shows a clear message
instead of opening the room. Hotels and 24-hour venues should leave it blank.
Resetting a link increments its version and invalidates the printed sticker;
you must rewrite it.

---

## 6. How a second person joins

They tap the same tag. The room fills in automatically and the chat opens.

Both phones must be on the **same node** (the same `workers.dev` URL). Nothing
is installed on their phone and they never see a Cloudflare page.

---

## 6a. Message in a bottle (crosses buyer nodes)

A bottle is a note packed into a link instead of a server:

```
https://your-node.your-subdomain.workers.dev/#b=b1.xxxxxxxx
```

Everything after `#` stays in the browser and is **never sent to any server**,
so it never appears in anyone's logs. Because every buyer runs the same build,
a bottle written on one node opens on any other node. The "sea" is wherever you
share links — a group chat, a forum, a Discord channel, a QR code on a poster.

**To throw one:** open **Settings → Message in a bottle → Write a bottle**,
write up to 500 characters (add your name if you like), and tap **Throw into
the sea**. Share the link that appears. On a phone, **Share the link** opens the
system share sheet; on a desktop it copies to the clipboard.

**To pick one up:** just open the link. The bottle appears immediately — no
room, no login, no app. You can add a line and throw it back, so a bottle grows
as it travels, or write your own. The last 20 bottles you opened are saved on
your device only and can be re-opened from the same settings block.

**Bottles are public.** The text is inside the link, so anyone who has the link
can read it. The app says this plainly. Never put secrets in a bottle. There is
no moderation service and no way to recall a link once it has been shared.

---

## 7. Classic rooms (no tag)

You can still create a room by hand from the login form: a room name and a
password of up to 15 characters each. Open **Settings → NFC Tap Link** to copy a
classic link:

```
https://your-node.your-subdomain.workers.dev/#room=myroom&pwd=K7mq2Zt
```

**Why the link looks like that:** everything after `#` stays inside the browser.
`room` and `pwd` are never sent to the server, so your password cannot leak from
the node. Do not move those values into a `?query=`, which *would* be sent.

For a classic room, **the password is the only thing between a stranger and
your conversation**, and it is short by design. Use random characters, not
`1234` or a birthday. A tag-derived room does not have this problem: its
password is a 256-bit value derived from the tag key.

**Changing a display name:** a tag link can omit `name`, in which case each
visitor joins as a randomly generated `Guest_XXXX`. After entering the room,
open **Settings → Your profile → Display name**, enter the name you want and
tap **Save**. Everyone already in the room sees the new name immediately —
there is no need to reconnect or re-tap the tag.

---

## 8. Optional: lock the tag against rewriting

NTAG21x tags support a 32-bit password (`PWD`) and a `PACK` byte. Enable it with
a proper writer (NFC Tools' Pro features, or NXP's TagWriter) so a passer-by
cannot silently overwrite your tag with their own link.

Be aware of what this does and does not buy you:

- It stops casual **re-writing and cloning** of the tag.
- It does **not** make the tag unreadable to a determined person with a
  dedicated reader. Physical possession remains the real security boundary.
- Write down the tag password. A locked tag you cannot authenticate is scrap.

---

## 9. Optional: alerts and restrictions

In <https://dash.cloudflare.com> → Workers and Pages → your worker →
**Settings → Variables**, add:

| Name | Value | Effect |
|---|---|---|
| `ALLOWED_ROOMS` | `myroom,work` | Comma-separated room names. Anything else is refused and disconnected. Tag-derived rooms are not affected |
| `NOTIFY_WEBHOOK_URL` | `https://api.day.app/your-key` | POSTs when someone joins any room, at most once per room every 10 minutes. Contains only the first 8 characters of the room hash — never the password, never a message |
| `REPORT_WEBHOOK_URL` | `https://...` | POSTs when a visitor reports a room. Carries the room hash, a coarse caller hash and a timestamp — never message content |

Redeploy or wait for the worker to pick up the new variables.

### Tap alerts (optional)

Set `NOTIFY_WEBHOOK_URL` if you want a message when someone taps your tag —
for example a customer at the front desk while you are briefly away:

- The POST fires when a **new member joins any room**, at most **once per room
  every 10 minutes**. A page refresh, a second visitor, and your own return
  during that window do not send another alert.
- The body is `{"content":"Someone tapped your NFC tag and joined room #a1b2c3d4"}`.
- The example value is [Bark](https://bark.day.app/) for iPhone. DingTalk,
  WeCom and Telegram expect a different JSON shape, so use a small forwarder
  if you prefer those.

---

## 10. What you are responsible for

Once deployed, the node runs on your account and under your name. Whoever
operates a service is the one who answers for how it is used.

- Publish your own **terms**, **privacy policy** and a **contact address** in
  the admin panel. Visitors see them in the app.
- Decide who may use the node and what for, and write it down. Starter
  templates are in [`docs/ACCEPTABLE-USE.md`](docs/ACCEPTABLE-USE.md) and
  [`docs/PRIVACY-POLICY.md`](docs/PRIVACY-POLICY.md) — **adapt them, do not
  ship them unchanged.**
- Visitors can report a room from **Settings → Report a problem**. A report
  carries only the room hash, the time and a coarse caller hash. The node
  cannot read messages, so a report cannot contain any.
- If something goes wrong, **Emergency shut-off** in the admin panel
  disconnects everyone at once and refuses new connections until you turn it
  back on.

> Nothing here is legal advice. The laws that apply to you depend on where you
> and your visitors are. If you are running this for customers or the public,
> ask a lawyer what you need.

---

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `deploy.cmd` says Node.js was not found | Install Node.js LTS from nodejs.org, then run it again |
| It says a `workers.dev` subdomain is needed | One-time setup: dashboard → Workers and Pages → Set up a subdomain, then run it again |
| You redeployed and your variables vanished | Check that `keep_vars = true` is still in `wrangler.toml`. Re-add the variables in the dashboard |
| Deploy stops with a login error | Run `deploy.cmd` again and complete the browser login. Nothing is half-written |
| Deploy succeeds but no URL is printed | Copy the address manually from the Cloudflare dashboard. Your token is still in `claim-token.txt` |
| "This node cannot be claimed" | No `CLAIM_TOKEN` is set and `ALLOW_UNCLAIMED` is not `1`. Deploy again with the variable, or set it in the dashboard and open the claim link |
| Tapping the tag does nothing | NFC is off, the screen is asleep, a thick case is in the way, or the tag holds no URI record |
| "This tag is not registered on this node" | The tag id is unknown to this node, or the tag was deleted. Create a new tag and rewrite |
| "This tag has been switched off" | The tag is disabled in the admin panel. Turn it back on |
| "This tag link has expired" | The room is older than the validity you set. Tap again, or raise the number of days on that tag |
| "This node has been switched off" | The owner used the emergency shut-off. Turn it back on in the admin panel |
| "The node security key changed" | The node's key differs from the one this browser remembers. If you are the owner and just redeployed, accept the new key in the admin panel. If you are not, do not continue |
| "This node does not allow that room" | The node has an allow-list (`ALLOWED_ROOMS`) and the room is not on it |
| "This tag link is not valid" | The room name or password on the tag is longer than 15 characters. Shorten it and rewrite the tag |
| "Could not join — check the link on your tag" | The link on the tag is truncated. Rewrite it |
| "Files are limited to 25 MB per transfer" | One transfer holds up to 25 MB and 100 files. Send big files in parts, or share them another way |
| "File not sent" | The connection dropped while sending, or the room grew mid-transfer. Check the connection and send again. The card shows **Failed** |
| A file card says **Incomplete** | The sender stopped or lost connection and nothing arrived for five minutes. Ask them to send it again |
| The room loads but is empty | The other person has not tapped yet, or they are on a different node URL |
| Someone joined but messages never arrive | One side is on a network that blocks WebSockets (rare corporate Wi-Fi). Try mobile data |
| No tap alert arrived | `NOTIFY_WEBHOOK_URL` is unset, the webhook service rejected the POST, or the same room was already alerted within the last 10 minutes |

---

## What the server can and cannot see

- **Cannot see:** message contents, the room password, the tag key, or even the
  room name in readable form. The room travels as a SHA-256 hash.
- **Can see:** that some client connected, how many clients are in a room
  (as hashes), and rough message timing and size.
- **Does store:** room settings, the tag registry, your branding, abuse reports
  (a fixed reason; text from the reporter is stored only if you switched on "Let reporters attach the exact text", which is off by default), encrypted notes
  left for later, and encrypted table bottles for up to 72 hours. Live chat
  messages are never stored.
- **Owner can read:** table bottles in their own browser, because the owner
  holds the tag key. Do not describe this product as invisible to the owner.

The shared key is derived from an ECDH exchange **combined with** your room
password. Even if the server tried to substitute keys in the middle, it does
not know the password and cannot derive the final key.

All messages use **ChaCha20-Poly1305 (RFC 8439) authenticated encryption** with
a fresh nonce per message. A packet that has been altered in transit, or that
was not produced with the right key, is dropped rather than processed.

---

## Owner controls and notes for later

**Strangers cannot create rooms.** A fresh node cannot be claimed without the
one-time token, and after that only your device (or an owner link) can create
rooms. Someone who finds the web address can open the page, but gets "This tag
is not set up on this node". Guests who tap your tag go straight in.

**Who is the owner?** The server checks a secret kept on your device, so a name
like "Owner" gives nothing. To restore owner powers on another device, copy the
**Owner credential** from **Settings → Owner credential**. Keep it private —
it is not part of the sticker link.
Opening your own tag on the same device also keeps you the owner.

**Room controls (Settings, owner only)**

| Control | What it does |
|---|---|
| Block members from sharing | Hides the Share button for everyone else. Anyone who already has the link can still use it. |
| Room lifetime | Any number of hours from 0 to 8760 (default: 0, never). After everyone has left, the link stops working once the time is up. You can always get back in. |
| Close room | Disconnects everyone now. The link stays closed until you open the room again. |

A link cannot be taken back from someone who has already seen it. To cut someone
off for good, delete the tag (or turn it off) and create a new one.

**Auto sign-out.** Everyone can pick 15, 30 or 60 minutes (default 30) in
Settings → Privacy. After that long with no activity the app leaves every room
and clears the chat from memory.

**Notes for later.** If you are alone in a room, a text message you send is
encrypted in your browser and held by your Worker for up to 7 days (20 notes,
1000 characters each). The next person to join receives it and the server
deletes it straight away. It needs a room password of at least 8 characters.
Photos and files are live only. The server can see that a note exists and how
big it is, not what it says.

**Lost your owner access?** First restore your encrypted Owner backup: open the
node and tap **Node owner? Restore access** under the login form (or use Node
administration → Owner backup → Restore from backup if you are already inside).
That brings back both your admin access and your tag links.

If you have no backup, you can take the node back from the Cloudflare
dashboard: open your Worker → Settings → Variables and set **both** a new
`CLAIM_TOKEN` (at least 20 random letters and digits) **and** a new
`RESET_OWNER` value, then deploy. The node becomes unclaimed again; open the
page and enter the new token in the claim box. If you deploy with `deploy.cmd`,
delete the old `claim-token.txt` first so you do not confuse it with the new
token. A claim token only works once,
so an old one never works again. Tags written with a master seed you no longer
have cannot be recovered — this is why the backup matters.

---

## Credits and license

Built on **NodeCrypt** — <https://github.com/shuaiplus/nodecrypt>, ISC license.
This kit adds the NFC tap-link layer, stable rotating tag links, the buyer
admin panel, message in a bottle, the deploy script and the packaging around it.
The upstream license and attribution are kept in `LICENSE`.

Nothing here is a promise of anonymity. It is a small, honest, self-hosted
private channel that costs nothing to run and needs no app to use.
