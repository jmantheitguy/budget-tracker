# my money ✿

A small budgeting PWA: log purchases by card and category, see budget left this month, ask "should I buy this?" with NYC/Texas sales tax included, and export a year-end Excel workbook for the CPA.

Node 24+ (Express, built-in `node:sqlite`), plain JS front end, no build step.

## Sign-in and roles

Username and password through [Better Auth](https://www.better-auth.com), stored in the same SQLite database as the app data. There is one shared budget.

- **Admin:** the first account, created from "first time? make the admin account" with `SETUP_CODE`. After that, public sign-up is closed. The admin sees everything but can't change the budget (the server refuses every write from the admin). In Settings the admin can add accounts, reset a password (which also signs that person out), sign someone out everywhere, or remove an account.
- The admin can't impersonate anyone, change roles, or edit someone's profile; those Better Auth admin endpoints are blocked.
- **User:** added by the admin with a temporary password. Logs purchases, income, and settings, and can change their own password.
- Passwords are hashed with scrypt. Sessions last 90 days and renew while in use.
- Sign-in is limited to 5 tries per 15 minutes and sign-up to 5 per hour, per IP, stored in the database. Every write, including sign-in, must come from the app's own origin.

## Environment

| Variable | |
| --- | --- |
| `SETUP_CODE` | Required, 16+ characters. Needed to create the admin account. Generate with `openssl rand -base64 24`. |
| `BETTER_AUTH_SECRET` | Required, 32+ characters. Signs session cookies; changing it signs everyone out. Generate with `openssl rand -base64 32`. |
| `APP_ORIGIN` | The public URL, such as `https://money.up.railway.app`. Requests from any other origin are refused. |
| `DATA_DIR` | Where `money.db` lives. On Railway, mount a volume at `/data` and set `DATA_DIR=/data`. |
| `CATEGORY_SET` | Optional. `generic` uses everyday categories (Housing, Dining, Shopping, …) for demos; unset uses her own categories. |

## Run locally

```sh
npm install
npm run dev   # http://localhost:3000, setup code: dev-setup-code-123456
```
