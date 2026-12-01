# Debt-Ball

A self-hosted, single-user **debt snowball planner**. Enter your debts, income and monthly costs, and it tells you exactly what to pay each week (or paycheck, or month), which debt to target, and when you'll be debt-free.

- **This Week:** one green "Pay now" amount per debt. Update balances from your card apps, pay, tap *Mark paid*.
- **Payoff Plan:** debt-free date, total interest, payoff order, balance chart, month-by-month schedule, and a snowball / avalanche / custom comparison with a "what if I paid more" input.
- **Budget:** take-home pay minus costs and scheduled loans shows the most you can afford to put toward debt.
- **Settings:** strategy, budget, backup export/import, account.

No personal data ships with the app. Everything you enter is stored on your server in one JSON file.

## How the numbers work

| | |
|---|---|
| **Set-aside** | Each debt's monthly minimum spread over your budget period: `minimum × 12 ÷ periods per year` (weekly = 52). |
| **Extra** | `budget − total set-aside`, sent to the target debt. If it's more than the target's balance, the rest cascades to the next debt. |
| **Target** | Snowball: smallest balance first. Avalanche: highest current APR first. Custom: your order. |
| **Pay now** | Extra + one-time extra (reimbursement, bonus) + the minimum for **non-autopay** debts due within the period. Never more than the balance. Autopay minimums are shown separately because they come out on their own. |
| **Payoff plan** | Monthly simulation starting next month from today's balances. Each month: interest at APR ÷ 12 is added, annual fees post in their month, minimums are paid, the rest of the budget goes to the target. Promo APRs switch to the regular APR on their end date. Paid-off minimums roll into the snowball because the budget stays the same. |
| **Warnings** | Budget below minimums, balances that stop going down, promos ending within 60 days (deferred-interest promos flagged), missing minimums or due days, and a debt budget higher than your Budget tab can afford. |

Debts marked **not in snowball** (a low-rate car loan, a mortgage) are paid on their own schedule. Their payments count as a fixed cost in the Budget tab.

This is a planning tool, not financial advice. Check figures against your statements.

## Run it

### Docker Compose (recommended)

```bash
git clone https://github.com/snapbizzle/Debt-Ball.git
cd Debt-Ball
docker compose up -d --build
docker compose logs debt-ball   # shows the one-time setup code
```

Open `http://your-server:8080`, enter a username, password and the setup code. Data lives in `./data`.

Once the CI image is published you can skip `--build` and pull `ghcr.io/snapbizzle/debt-ball:latest`.

### Node (no Docker)

Needs Node 20 or newer. No `npm install` required: there are no dependencies.

```bash
npm start            # http://localhost:8080
npm test             # payoff engine tests
```

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8080` | Port to listen on |
| `HOST` | `0.0.0.0` | Interface to bind |
| `DATA_DIR` | `./data` (`/data` in Docker) | Where `state.json` and `auth.json` are stored |
| `COOKIE_SECURE` | `false` | Set `true` when served over HTTPS |
| `SESSION_DAYS` | `30` | How long a sign-in lasts |
| `APP_USERNAME` / `APP_PASSWORD` | – | Create the account on first start instead of using the setup screen |
| `SETUP_CODE` | random | Fix the first-run setup code instead of a random one |

## Security

- One account per instance. Passwords are hashed with scrypt; sessions are signed, HttpOnly, SameSite=Strict cookies.
- First-run setup needs a code printed in the server log, so nobody else can claim a freshly deployed instance.
- 10 failed sign-ins per IP locks that IP out for 15 minutes. Changing your password signs out every other device.
- If the app is reachable from the internet, put it behind HTTPS (Caddy, Nginx, Traefik or a Cloudflare Tunnel) and set `COOKIE_SECURE=true`.

**Forgot your password?** Run `docker compose exec debt-ball node scripts/reset-password.js` (or `npm run reset-password`), restart, and create the account again with the new setup code. Your data is kept.

## Backups

Settings → **Export backup** downloads a JSON file. **Import backup** restores one. On the server, back up `data/state.json` (a `state.json.bak` of the previous save is kept automatically).

## Project layout

```
server.js            HTTP server, auth, JSON storage (no dependencies)
public/engine.js     Payoff math: plan, simulation, budget, alerts (shared by browser and tests)
public/app.js        UI
public/styles.css    Styles (light and dark)
test/                node:test tests for the engine
scripts/             Maintenance scripts
```

## License

MIT
