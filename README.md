# my money ✿

A small budgeting PWA: log purchases by card and category, see budget left this month, ask "should I buy this?" with NYC/Texas sales tax included, and export a year-end Excel workbook for the CPA.

Node 24+ (Express, built-in `node:sqlite`), plain JS front end, no build step.

## Sign-in

Username and password through [Better Auth](https://www.better-auth.com), stored in the same SQLite database as the app data.

- **First time:** tap "first time? make an account" and enter a username, a password (10+ characters), and `SETUP_CODE`. Creating an account always needs the setup code, so nobody else can sign up.
- Passwords are hashed with scrypt. Sessions last 90 days and renew while the app is in use. Settings has "change password" (signs out every other device) and "sign out other devices".
- Sign-in is limited to 5 tries per 15 minutes and sign-up to 5 per hour, per IP. Limits are stored in the database, so they survive the app sleeping.
- Every write, including sign-in, must come from the app's own origin.

## Environment

| Variable | |
| --- | --- |
| `SETUP_CODE` | Required, 16+ characters. Needed to create an account. Generate with `openssl rand -base64 24`. |
| `BETTER_AUTH_SECRET` | Required, 32+ characters. Signs session cookies; changing it signs everyone out. Generate with `openssl rand -base64 32`. |
| `APP_ORIGIN` | The public URL, such as `https://money.up.railway.app`. Requests from any other origin are refused. |
| `DATA_DIR` | Where `money.db` lives. On Railway, mount a volume at `/data` and set `DATA_DIR=/data`. |

## Run locally

```sh
npm install
npm run dev   # http://localhost:3000, setup code: dev-setup-code-123456
```
