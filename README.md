# GE Alchemist

Live OSRS Grand Exchange flip advisor with a chat backend.

## What it does

- Pulls live OSRS GE mapping, latest price, and 1h volume feeds
- Computes tax-adjusted profit with the current GE tax: 2% rounded down, capped at 5,000,000 gp per item, with exempt items handled
- Ranks flips by the user's prompt, with modes for safe, bulk, ROI, low budget, high capital, and speculative catalyst flips
- Shows buy price, sell price, profit, ROI, hourly volume, GE limit, profit per limit, risk label, warnings, and why each item was chosen
- Builds cash-stack allocation plans for stack prompts such as `500k`, `10m`, `250m`, or `1b`
- Flags suspicious stale-looking spreads, zero-volume items, and thin-liquidity flips
- Uses OpenAI for natural-language replies when `OPENAI_API_KEY` is set
- Falls back to a local rank-and-explain response when no key is configured

## Run locally

Run the local proxy server so the site can fetch the live GE feeds:

Example:

```powershell
npm start
```

Then open `http://localhost:3000`.

## Regression checks

Start the app, then run:

```powershell
$env:TEST_BASE_URL='http://localhost:3000'; npm run test:regression
```

## Optional OpenAI setup

Set these environment variables before starting the app:

- `OPENAI_API_KEY`
- `OPENAI_MODEL` if you want to override the default `gpt-5.2`
