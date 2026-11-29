# FizzTrade Live Monitor (demo)

Live stock and trade monitor for a soft drink trader working with 3 Bristol partner warehouses.
Node.js + Express, Postgres (Neon), live updates via Server-Sent Events, Leaflet map (bundled), live Bristol weather from Open-Meteo (free, no API key).

Features: live operations map with moving delivery trucks and delay alerts, warehouse stock board, weather-driven 5-day demand outlook,
heatwave what-if scenario, smart reorder suggestions (one click to order), sales by product and partner, orders with live ETAs,
partner accounts, CSV exports (`/api/export/stock.csv`, `/api/export/orders.csv`).

## Run locally
    npm install
    DATABASE_URL="postgres://..." npm start

Tables are created and filled with sample data automatically on first start.

## Environment variables
- `DATABASE_URL` (required): Neon connection string
- `SIMULATE` (optional, default `true`): background demo activity
- `TICK_MS` (optional, default `3000`): how often the simulated activity runs

## API
- `GET /api/state`, `GET /api/stream` (live)
- `POST /api/orders` `{company, type: in|out, product, qty}`
- `POST /api/orders/:no/advance`, `POST /api/pause` `{paused}`, `POST /api/reset`
