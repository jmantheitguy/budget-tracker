# my money ✿

A small budgeting PWA: log purchases by card and category, see budget left this month, ask "should I buy this?" with NYC/Texas sales tax included, and export a year-end Excel workbook for the CPA.

Node 24+ (Express, built-in `node:sqlite`), plain JS front end, no build step.

## Sign-in

Passkeys only (Face ID / Touch ID). There is no password to guess or phish.

- **First device:** open the app, enter `SETUP_CODE`, and approve Face ID. That enrolls a passkey and signs in.
- **New phone:** use "new phone? set it up" with the setup code, or "add this device" in Settings from a signed-in device.
- Sessions are random tokens stored hashed in the database. They last 180 days after the last visit, and you can revoke them by signing out, removing a passkey, or "sign out other devices".
- Setup code attempts are rate-limited per IP (5 per 15 min) and overall (20 per hour). Writes must come from the app's own origin.

## Environment

| Variable | |
| --- | --- |
| `SETUP_CODE` | Required, 16+ characters. Only enrolls passkeys. Generate with `openssl rand -base64 24`. |
| `APP_ORIGIN` | The public URL, such as `https://money.up.railway.app`. Passkeys are bound to this hostname, so changing the domain later means enrolling again. |
| `DATA_DIR` | Where `money.db` lives. On Railway, mount a volume at `/data` and set `DATA_DIR=/data`. |

## Run locally

```sh
npm install
npm run dev   # http://localhost:3000, setup code: dev-setup-code-123456
```
