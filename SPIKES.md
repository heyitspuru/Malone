# Phase 0 — Spikes

Per the spec these gate everything: **no Phase 1 work starts until all three are ticked here.**
Nothing below can be signed off from code review — each needs a real Chrome profile, a real GCP
project, and a real phone.

## Setup (once)

### 1–3. Build and load the extension — **done, except the Chrome click**

Steps 1 and 2 are already complete in this checkout:

1. ~~`npm install`~~ — done.
2. ~~Generate a signing key and pin the extension id~~ — done. `malone-key.pem` exists
   (git-ignored — **back it up**, losing it changes the id), its public half is in `.env` as
   `WXT_EXTENSION_KEY`, and `npm run build` has been run.

**The extension id is therefore already fixed, before Chrome has ever seen the extension:**

```
<your-extension-id>
```

That is the **Item ID** step 4c asks for, so you can do the whole GCP setup first and load the
extension once, already working. Because the id comes from the key rather than the folder path,
`npm run dev` and `npm run build` now produce the *same* id, and moving this folder won't break
OAuth.

Re-derive it any time:

```bash
openssl rsa -in malone-key.pem -pubout -outform DER 2>/dev/null | \
  node -e "const c=require('crypto');const d=[];process.stdin.on('data',x=>d.push(x)).on('end',()=>\
console.log(c.createHash('sha256').update(Buffer.concat(d)).digest('hex').slice(0,32)\
.replace(/[0-9a-f]/g,h=>String.fromCharCode(97+parseInt(h,16)))))"
```

3. **Your part.** Load it into your **everyday Chrome profile**, not the throwaway one `wxt dev`
   opens — the gate requires "a real Chrome profile", and spikes (b) and (c) need the Google
   account whose Gmail you actually use:
   - `chrome://extensions` → **Developer mode** on → **Load unpacked** →
     select `.output/chrome-mv3/`
   - **Confirm the ID on the card reads `<your-extension-id>`.** It was computed
     from the key rather than read back from Chrome, so this is the one place it's worth
     checking before you register it with Google. If it differs, use what Chrome shows.

   For live rebuilds while iterating, run `npm run dev` and load `.output/chrome-mv3-dev/`
   instead; same id.

   The build before step 4 has **no `oauth2` block at all** — Chrome rejects a manifest whose
   `oauth2.client_id` is empty (`Invalid value for 'oauth2.client_id'`), so it is omitted
   entirely until `.env` has one, and the build prints a warning saying so. Spike (a) runs
   without it; (b) and (c) need it, so rebuild and reload after step 4c.

### 4. Gmail API + OAuth in your own GCP project

Google renamed this area to **Google Auth Platform**; older guides say "OAuth consent screen".
Same thing.

**4a. Project + API**

1. <https://console.cloud.google.com> → project picker → **New Project** (name it `malone`) →
   make sure it's selected afterwards.
2. **APIs & Services → Library** → search **Gmail API** → **Enable**. Enabling the API is
   separate from requesting the scope; missing this gives a 403 with
   `Gmail API has not been used in project ... before or it is disabled`.

**4b. Consent screen, scope, test user**

3. **APIs & Services → OAuth consent screen** (or **Google Auth Platform → Branding**):
   - User type **External**. *Internal* only exists on Workspace orgs, and personal Gmail
     accounts don't have it.
   - App name `Malone`, user support email and developer email = your own address. Nothing else
     is required — logo, domains, and links are for verification, which we are never doing.
4. **Audience** (or the consent screen's *Test users* section):
   - Publishing status must stay **Testing**. Do not click *Publish app*.
   - **Add users** → your own Gmail address. It must be the same account you're signed into
     Chrome with, or `getAuthToken` returns the account-mismatch error.
5. **Data access** (or *Scopes* → **Add or remove scopes**):
   - Filter for `gmail.modify`, tick `https://www.googleapis.com/auth/gmail.modify`
     (listed as **Restricted**), **Update**, **Save**.
   - Add nothing else. `gmail.readonly` in particular is never needed — `modify` already covers
     reading, and requesting both widens the grant for no gain.

   Restricted scopes normally require CASA review; **Testing** mode with yourself as the sole
   test user is what exempts us, and is exactly why the spec keeps this off the Web Store.

**4c. OAuth client**

6. **APIs & Services → Credentials → Create credentials → OAuth client ID**
   - Application type: **Chrome Extension**
   - Name: `Malone`
   - **Item ID**: the id you derived in step 2 (also shown on the extension card)
   - **Create** → copy the client id (`...apps.googleusercontent.com`). There is no client
     secret for this type, which is correct — don't go looking for one.
7. Open `.env` (already created) and paste the client id into the empty
   `WXT_GOOGLE_CLIENT_ID=`. Then `npm run build` and hit **Reload** on the extension card.

Verify it took: `chrome://extensions` → Malone → **Details** → the manifest's `oauth2.client_id`
should be your id, not empty. Or from this folder:

```bash
node -e "console.log(require('./.output/chrome-mv3/manifest.json').oauth2)"
```

### 5. Token expiry during the 7-day gate

Apps in **Testing** get refresh tokens that Google expires after **7 days**. The daily-drive
gate is 7 consecutive days, so expect one re-consent prompt mid-soak. That is normal and not a
spike failure — re-consent and carry on. Do **not** "fix" it by publishing the app: production +
restricted scopes means CASA verification, which the spec puts out of scope.

Log it in the sign-off notes if it happens, so a re-consent isn't later mistaken for a bug.

## Running the spikes

**Spike (a) runs itself.** Open Gmail and it fires once rows render, logging a green `PASS` or
red `FAIL` to the ordinary console — no DevTools context switching needed just to see whether
the thing works. The **toolbar popup** shows the same verdict plus live row count and observer
rate.

For manual runs, `malone.*` lives in the content script's isolated world: DevTools → Console →
switch the context dropdown from `top` to **Malone**. (If `malone` is undefined, that dropdown
is why.)

| | |
|---|---|
| `malone.spikeAnchors()` | re-run spike (a) for the current view |
| `malone.demo(true/false)` | paint/clear demo colours — same as the popup button |
| `malone.rate()` | observer fires in the last second |
| `malone.ids` | thread ids currently on screen |
| `malone.spikeLabels()` / `malone.clear(id)` | spikes (b) + (c); need step 4 |

The demo colours are **fake** — rows rotate through all seven states, nothing is classified and
no labels are written. It exists to prove the paint path, not to show real status.

### (a) Row anchors

Visit each view — Primary, a category tab (Promotions/Updates), a search result, a label view —
and re-run `malone.spikeAnchors()` in each. Every run must report `rows > 0`,
`identified === rows`, and `selfTriggeredFires === 0`.

Then, with demo colours **on** so repainting is actually exercised:
- Scroll fast through 200+ rows, switch tabs/views, resize the window.
- `malone.rate()` must stay **≤ ~7** fires/sec.
- Colours must reappear on recycled rows after Gmail re-renders.

`selfTriggeredFires` is the important number: it proves our own DOM writes don't wake the
observer, which is the infinite-loop failure mode.

**Verified on a real inbox (2026-07-22, dark theme, 12.5k threads):** 50/50 rows identified,
all unique, all hex, fallback decode agreed with the primary attribute on all 50 rows, spike
auto-ran `PASS`, all seven colours rendered with no layout shift. Remaining boxes below still
need the other views and the scroll/resize soak.

**Anchor chain (document any change here):**
1. `[data-legacy-thread-id]` → already the Gmail API's hex thread id.
2. `[data-thread-id]` → `#thread-f:<decimal>` permalink form, converted to hex.
Rows are located by `closest('tr')` from those carriers, inside `div[role="main"] table[role="grid"]`.
No class names anywhere. All of it lives in `lib/anchors.ts`.

- [ ] Primary · [ ] category tab · [ ] search · [ ] label view · [ ] survives re-render + resize
- [ ] Observer ≤ ~7/s under fast scroll
- [ ] Anchor chain above still accurate

### (b) OAuth — part of `malone.spikeLabels()`

Consent prompt appears, `gmail.modify` is the only scope shown, token comes back.

Cold-worker refresh, separately:
1. `chrome://serviceworker-internals` → stop Malone's worker (or wait ~30s idle).
2. Back in Gmail, run `malone.spikeLabels()` again → must succeed without a new prompt.

`lib/gmail.ts` retries once on 401 after dropping the cached token; that is the path being proven.

- [ ] Consent flow completes, scope is `gmail.modify` and nothing else
- [ ] Call succeeds after the worker was killed mid-session

### (c) Label round-trip — `malone.spikeLabels()` then `malone.clear(<threadId>)`

`spikeLabels()` creates all seven `Malone/*` labels and applies `Malone/Applied` to the first
thread on screen.

1. Confirm the label list in Gmail web.
2. **Check phone Gmail** — the label must be visible there.
3. `malone.clear('<threadId>')` → assert passes, label gone from web *and* phone.

- [ ] Seven labels created
- [ ] Applied label visible on phone
- [ ] Removed cleanly, gone on phone

---

## Sign-off

| Spike | Passed | Date | Notes |
|---|---|---|---|
| (a) row anchors | ◐ | 2026-07-22 | PASS in `#inbox` and a label view: 50/50 identified, unique, hex, fallback decode agreed with the primary on all 50. `self-triggered 0`, `observer/s 2`. Category tab + search views and the scroll/resize soak still outstanding. |
| (b) OAuth | ◐ | 2026-07-22 | Consent granted, `gmail.modify` only, API calls succeed. Cold-worker token recovery still outstanding. |
| (c) label round-trip | ◐ | 2026-07-22 | 7 labels created, `Malone/Applied` applied to `19f88db97e0d0f7d` and **confirmed visible on phone Gmail**. Removal-confirmed-on-phone still outstanding. |

### Remaining before Phase 1

- [ ] `malone.spikeAnchors()` PASS in a **category tab** and in a **search result**
- [ ] Demo colours on → scroll 200+ rows, switch views, resize → `observer/s` stays ≤ ~7 and
      colours reappear on recycled rows
- [ ] **Cold-worker recovery**: leave Gmail idle >30s so MV3 kills the worker, then hit
      *Run label round-trip* again — must succeed with no new consent prompt. (Easier than
      `chrome://serviceworker-internals`; the worker self-terminates.)
- [ ] *Clear Malone labels* → confirm the label disappears **on the phone**, not just in the log

### Bugs found and fixed during spiking

1. `ensureLabels` returned every label in the account (25) instead of Malone's 7, so `readLabels`
   reported the user's own labels as ours and the clear-check could never pass.
2. `paint()` stamped `MARK` on Gmail's rows; since the observer skips mutations inside marked
   nodes, painted rows became invisible to it — recycled rows would have kept stale colours.
3. The `noSelfTrigger` check counted ambient Gmail re-renders as self-triggered. It now
   subtracts an idle baseline and reports `ambientFires` alongside.
