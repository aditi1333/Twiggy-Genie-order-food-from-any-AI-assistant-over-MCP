# Twiggy Genie

Food ordering chat for the Twiggy menu. The web app talks to an Express API. The API stores restaurants, dishes, carts, orders, and chat history in SQLite, and uses Gemini plus an in-process MCP server to search food, edit the cart, and place orders.

The database that ships with this project is:

- `server/storage/twiggy.db`
- `server/storage/twiggy.db-wal`
- `server/storage/twiggy.db-shm`

Keep those three files together. The server opens `server/storage/twiggy.db` on startup. If the catalog tables are empty, it seeds them from `data/restaurants.json` and `data/dishes.json`. Your current file already has the catalog, so a normal start does not rebuild it.

## What you need

- Node.js 22 or newer (the server uses the built-in `node:sqlite` module)
- A Gemini API key, used only for the chat agent

## First-time setup

From the project root (`D:\Twiggy_Genni`):

```powershell
copy .env.example .env
```

Open `.env` and set `GEMINI_API_KEY` to your key. Leave `DB_PATH=./storage/twiggy.db` so the server uses the database above.
The default chat model is `gemini-3.5-flash-lite`; set `GEMINI_MODEL` only if you want to use another model supported by your Gemini API key. Restart the API after changing `.env`.

Install dependencies once:

```powershell
cd server
npm install
cd ..\frontend
npm install
```

## Run the app

Use two terminals.

Terminal 1, API (port 3001):

```powershell
cd D:\Twiggy_Genni\server
npm run dev
```

You should see `Twiggy Genie server listening on http://0.0.0.0:3001`.

Terminal 2, web app (port 5173):

```powershell
cd D:\Twiggy_Genni\frontend
npm run dev
```

Open [http://localhost:5173](http://localhost:5173).

Sign up with an email and password. The account is stored in `twiggy.db`. Then ask Genie for a dish, add it to the cart, and preview the order. Chat needs `GEMINI_API_KEY`. Login, the menu API, and the cart work without it.

## Useful checks

Health, including restaurant and dish counts from the database:

```powershell
curl http://127.0.0.1:3001/api/health
```

Production-style start, after a build:

```powershell
cd D:\Twiggy_Genni\server
npm run build
npm start
```

```powershell
cd D:\Twiggy_Genni\frontend
npm run build
npm run preview
```

## Ports and files

| Piece | Where |
| --- | --- |
| Web app | http://localhost:5173 |
| API and MCP | http://127.0.0.1:3001 (`/api/...` and `/mcp`) |
| Config | `.env` (copy from `.env.example`) |
| Database | `server/storage/twiggy.db` plus the `-wal` and `-shm` files |
| Menu source data | `data/restaurants.json`, `data/dishes.json` |
