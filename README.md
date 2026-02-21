# Wealthsimple Activity Bridge

A Firefox extension that exports Wealthsimple activity into CSV with account/date selection and order/security detail hydration.

This project is built specifically for Wealthfolio CSV import:
[https://wealthfolio.app/docs/guide/activities/#csv-import](https://wealthfolio.app/docs/guide/activities/#csv-import)

## Features

- Query-based export (does not depend only on currently visible activity rows)
- Account multi-select with `(all)` option
- Date range filtering
- CSV columns:
  - `date,account,symbol,quantity,activityType,unitPrice,currency,fee,amount`
- Activity normalization rules for Wealthsimple-specific activity types
- In-page hydration status indicator

## Project Structure

- `manifest.json` - Firefox extension manifest (MV3)
- `src/content.js` - content script UI, mapping logic, CSV export
- `src/injected.js` - in-page fetch interceptor and GraphQL request runner

## Load in Firefox (Temporary Add-on)

1. Open `about:debugging#/runtime/this-firefox`
2. Click **Load Temporary Add-on**
3. Select `/Users/haozhu/Locals/Code/wealthfolio_ws_bridge/manifest.json`
4. Open Wealthsimple activity page and test export

## How It Works

- `src/injected.js` intercepts GraphQL traffic in page context
- `src/content.js` renders the exporter panel and sends fetch/hydration commands
- Export flow:
  1. Fetch activity feed by selected accounts + time range
  2. Hydrate security/order details
  3. Normalize and export CSV

## Notes

- This project is intended for personal use with your own authenticated Wealthsimple session.
- Do not commit secrets, tokens, cookies, or private account exports.
