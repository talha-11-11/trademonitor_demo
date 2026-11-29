# FizzTrade Live Monitor (demo)

Live stock and trade monitor for a soft drink trader working with 3 Bristol partner warehouses.
Node.js + Express, Postgres (Neon), live updates via Server-Sent Events.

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
