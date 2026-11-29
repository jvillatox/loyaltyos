# Widget Integration

The LoyaltyOS Widget (`apps/widget`) is an embeddable Web Component built with Lit. Add a loyalty panel to any website with a single script tag. Themes via CSS custom properties. ~45 KB gzipped.

## Security model

The widget never holds a long-lived credential. There are two scoped API keys, and only the safe one ever reaches the browser:

- **`SERVER` key** — full program access. **Never ship this to the browser.** It stays on your backend and is used only to mint short-lived member tokens.
- **`CLIENT` key** — read-only, public-catalog only. This is the key you embed in a page to show rewards to anonymous visitors.

Create and manage both keys from the **admin panel** ("API keys") or the **CLI** —
see [Creating API keys](#creating-api-keys) below.

A member is authenticated with a **short-lived, read-only member token** (`lomem_…`, default 15-minute TTL). Your backend issues it with the `SERVER` key and hands it to the widget via `setAuthToken()`. The widget sends it as `Authorization: Bearer lomem_…`.

## Creating API keys

You can create, list, rotate and revoke API keys from the **admin panel**
(`Settings → API keys`) or from the CLI.

### From the admin panel

1. Open **API keys** in the admin panel.
2. Click **Create** and pick a **type**:
   - **CLIENT** — "For the widget on your website (public, only shows the catalog)". This is the key you embed in the page.
   - **SERVER** — "For your sales system or server (private, never put it on your website)". This key stays on your backend. Only SUPER_ADMIN can create it.
3. Optionally set an expiration, then copy the key — it is shown only once.

To rotate a key without breaking integrations, choose a grace window (the old key
stays valid for 24 hours, 3 days or 7 days) or revoke it immediately. Revoking a
key stops every integration using it instantly.

### From the CLI (first SERVER key in production)

In production the development seed key (`dev-key`) is blocked by the boot guard, so
you must create your first **SERVER** key with the CLI before the widget can mint
member tokens:

```bash
pnpm --filter @loyaltyos/api admin:apikey:create \
  --program prog_dev --name "Backend server" --scope SERVER
```

The command prints the plaintext key once — store it as `LOYALTYOS_SERVER_KEY`.
Other commands:

```bash
pnpm --filter @loyaltyos/api admin:apikey:list --program prog_dev
pnpm --filter @loyaltyos/api admin:apikey:rotate --id <key-id> --mode grace --grace-hours 24
pnpm --filter @loyaltyos/api admin:apikey:revoke --id <key-id>
```

Keys created before this release (e.g. a seed `dev-key`) do not start with `loak_`
and are marked "legacy" in the panel — rotate them to a new secure key.

## Quick Start

### Script tag (CDN or self-hosted)

```html
<script type="module" src="https://cdn.example.com/loyalty-widget.js"></script>

<loyalty-widget
  program-id="prog_dev"
  api-base="https://api.example.com/api/v1"
  client-key="ck_live_…"
  mode="full"
></loyalty-widget>
```

### npm (for bundlers)

```bash
pnpm add @loyaltyos/widget
```

```typescript
import "@loyaltyos/widget";
```

```html
<loyalty-widget
  program-id="prog_dev"
  api-base="https://api.example.com/api/v1"
  client-key="ck_live_…"
  mode="full"
></loyalty-widget>
```

## CORS

The API rejects cross-origin requests by default. Before the widget works on a
merchant site, add that site's origin to `CORS_ORIGINS` on the LoyaltyOS server —
a comma-separated list of the admin origin, the portal origin, and every merchant
domain that embeds the widget:

```bash
CORS_ORIGINS=https://admin.example.com,https://portal.example.com,https://shop.example.com
```

The wildcard `*` is not supported (with `credentials: true` it would never match),
so list each origin explicitly.

## Attributes

| Attribute      | Type    | Default     | Description                                                 |
| -------------- | ------- | ----------- | ----------------------------------------------------------- |
| `program-id`   | string  | —           | Program ID for multi-tenant scoping (required)              |
| `api-base`     | string  | —           | API base URL, must end in `/api/v1` (required)              |
| `auth-token`   | string  | —           | Short-lived member token (`lomem_…`) for authenticated view |
| `client-key`   | string  | —           | CLIENT key for the anonymous rewards catalog                |
| `theme`        | string  | `"auto"`    | `"light"`, `"dark"`, or `"auto"`                            |
| `accent-color` | string  | `"#7c3aed"` | Primary accent color                                        |
| `locale`       | string  | auto        | `"es-MX"` or `"en-US"` (alias: `data-lang`)                 |
| `compact`      | boolean | `false`     | Compact spacing                                             |
| `mode`         | string  | `"full"`    | Display mode: `"full"` or `"mini"`                          |

If `api-base` does not end in `/api/v1`, the widget logs a `console.warn`.

## Authenticating a member

The widget renders two views:

1. **Visitor view** (no `auth-token`) — shows the public rewards catalog (when a `client-key` is set) plus a "Sign in" button.
2. **Member view** (`auth-token` set) — shows points, badges, rewards, and tier.

Your backend issues the member token, then you hand it to the widget:

```javascript
const widget = document.querySelector("loyalty-widget");
widget.setAuthToken(memberToken); // switches to the member view
```

Pass `null` to return to the visitor view:

```javascript
widget.setAuthToken(null);
```

### Issuing a member token from your backend

`POST /api/v1/members/:id/session-token` is **SERVER-only**. It returns a `lomem_…` token that is read-only and expires (default 900 s, max 3600 s).

```bash
curl -X POST "https://api.example.com/api/v1/members/mem_001/session-token" \
  -H "x-api-key: sk_live_…" \
  -H "x-program-id: prog_dev" \
  -H "content-type: application/json" \
  -d '{"ttlSeconds": 900}'
```

Response:

```json
{
  "data": {
    "token": "lomem_…",
    "expiresAt": "2026-11-11T00:15:00.000Z",
    "memberId": "mem_001"
  }
}
```

Node (fetch):

```javascript
// Keep the token in the member's session on your backend and reuse it until
// it is close to expiring. Mint a new one only when needed.

async function issueMemberToken(session) {
  const MARGIN_MS = 60_000; // refresh when fewer than 60s remain
  const cached = session.loyaltyToken;

  if (cached && new Date(cached.expiresAt).getTime() - Date.now() > MARGIN_MS) {
    return cached.token;
  }

  const res = await fetch("https://api.example.com/api/v1/members/mem_001/session-token", {
    method: "POST",
    headers: {
      "x-api-key": process.env.LOYALTYOS_SERVER_KEY,
      "x-program-id": process.env.LOYALTYOS_PROGRAM_ID,
      "content-type": "application/json",
    },
    body: JSON.stringify({ ttlSeconds: 900 }),
  });

  const { data } = await res.json();
  session.loyaltyToken = { token: data.token, expiresAt: data.expiresAt };
  return data.token;
}
```

### Handling token expiry

Member tokens are short-lived by design. Don't mint a new one on every page load.
Store the token (and its `expiresAt`) in the member's session on your backend and
reuse it until shortly before it expires, as in the `issueMemberToken` helper above.
Request a fresh token only when that margin is crossed, or when the widget emits
`loyaltyos:auth-required` — the signal that the token was revoked or already expired:

```javascript
widget.addEventListener("loyaltyos:auth-required", async () => {
  const token = await issueMemberToken(session); // reissues only if needed
  widget.setAuthToken(token);
});
```

## Display Modes

### Full mode (`mode="full"`)

Shows all sub-components stacked vertically:

- **Points card** — current balance with confirmed/pending breakdown
- **Tier card** — current tier with progress bar to next tier
- **Top 3 rewards** — most relevant rewards with points cost
- **Badges gallery** — unlocked badges with images

### Mini mode (`mode="mini"`)

Compact single-card view:

- Points balance
- Quick "View rewards" link

## Standalone Components

Each sub-component reads the same attributes from itself or its closest `loyalty-widget` ancestor:

```html
<loyalty-points-card
  program-id="prog_dev"
  api-base="https://api.example.com/api/v1"
  auth-token="lomem_…"
></loyalty-points-card>

<loyalty-tier-card
  program-id="prog_dev"
  api-base="https://api.example.com/api/v1"
  auth-token="lomem_…"
></loyalty-tier-card>

<loyalty-rewards-top3
  program-id="prog_dev"
  api-base="https://api.example.com/api/v1"
  client-key="ck_live_…"
></loyalty-rewards-top3>

<loyalty-badges-gallery
  program-id="prog_dev"
  api-base="https://api.example.com/api/v1"
  auth-token="lomem_…"
></loyalty-badges-gallery>
```

## Theming

Override CSS custom properties to match your brand:

```css
loyalty-widget {
  --loy-font-family: "Inter", sans-serif;
  --loy-color-primary: #7c3aed;
  --loy-color-primary-text: #ffffff;
  --loy-color-surface: #ffffff;
  --loy-color-text: #0f172a;
  --loy-color-text-secondary: #64748b;
  --loy-color-success: #16a34a;
  --loy-color-warning: #ea580c;
  --loy-radius-sm: 4px;
  --loy-radius-md: 8px;
  --loy-radius-lg: 12px;
  --loy-space-sm: 8px;
  --loy-space-md: 16px;
  --loy-space-lg: 24px;
  --loy-space-xl: 32px;
  --loy-font-size-md: 14px;
  --loy-shadow-sm: 0 1px 2px 0 rgb(0 0 0 / 0.05);
}
```

## Events

The widget dispatches one custom DOM event:

| Event                     | When                                         |
| ------------------------- | -------------------------------------------- |
| `loyaltyos:auth-required` | The API returned 401 (token expired/revoked) |

## Build

```bash
pnpm --filter @loyaltyos/widget build
```

Output in `apps/widget/dist/`:

- `loyalty-widget.js` — ES module (entry point)
- `loyalty-widget.umd.cjs` — UMD fallback

## Browser Support

All modern browsers that support Web Components (Chrome, Firefox, Safari, Edge). No polyfills needed.
