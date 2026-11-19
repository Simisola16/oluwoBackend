# Oluwo of Iwoland — MongoDB Backend

This folder contains the entire Node.js + Express + MongoDB backend for the Oluwo of Iwoland website, replacing Firebase Firestore & Firebase Auth.

## Structure

```text
backend/
├── server.js                          # Express REST API + static website server
├── db.js                              # MongoDB connection, indexes & default admin seeding
├── middleware/
│   └── auth.js                        # JWT admin authentication middleware
├── scripts/
│   ├── backup-firebase-to-mongo.js    # Backs up all Firebase Firestore data into MongoDB + JSON
│   └── set-admin.js                   # CLI tool to create or update an admin login
├── backups/
│   └── firebase-backup-latest.json    # Local JSON snapshot of the Firebase backup
├── .env                               # MongoDB URI, JWT secret, default admin credentials
├── .env.example                       # Template environment file
└── package.json
```

## Quick Start

1. Open a terminal in the `backend` folder:
   ```bash
   cd backend
   npm install
   npm start
   ```
2. Open the website in your browser:
   - Website: `http://localhost:5000`
   - Admin Panel: `http://localhost:5000/admin.html`
   - API Health Check: `http://localhost:5000/api/health`

> Tip: If you open the HTML files using VS Code Live Server (e.g. `http://127.0.0.1:5500`), the frontend automatically talks to `http://localhost:5000/api` as long as `npm start` is running in `backend/`.

## Admin Login

A default admin account is seeded automatically into MongoDB's `admins` collection from `backend/.env`:
- **Email**: `admin@oluwo-iwoland.org`
- **Password**: `OluwoAdmin@2026`

To change the admin password or add another admin account:
```bash
cd backend
npm run admin:set -- your-email@example.com YourNewStrongPassword
```

## Re-run Firebase Backup Anytime

To pull fresh data from Firebase Firestore into MongoDB (safe & idempotent — won't duplicate existing migrated items):
```bash
cd backend
npm run backup:firebase
```

## API Endpoints

| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/api/health` | Public | Server & MongoDB health check |
| `POST` | `/api/auth/login` | Public | Admin login (returns JWT token) |
| `GET` | `/api/auth/me` | Admin | Verify current admin session |
| `POST` | `/api/auth/logout` | Public | Logout |
| `POST` | `/api/auth/change-password` | Admin | Change admin password |
| `GET` | `/api/settings/hero` | Public | Fetch current hero image |
| `PUT` | `/api/settings/hero` | Admin | Upload / replace hero image |
| `DELETE` | `/api/settings/hero` | Admin | Delete hero image |
| `GET` | `/api/news` | Public | List news (supports `?limit=4`) |
| `POST` | `/api/news` | Admin | Create news item |
| `PUT` | `/api/news/:id` | Admin | Update news item |
| `DELETE` | `/api/news/:id` | Admin | Delete news item |
| `GET` | `/api/activities` | Public | List activities (supports `?limit=4&status=upcoming\|past`) |
| `POST` | `/api/activities` | Admin | Create activity |
| `PUT` | `/api/activities/:id` | Admin | Update activity |
| `DELETE` | `/api/activities/:id` | Admin | Delete activity |
| `GET` | `/api/gallery` | Public | List gallery images (supports `?limit=6`) |
| `POST` | `/api/gallery` | Admin | Upload single or multiple gallery images |
| `DELETE` | `/api/gallery/:id` | Admin | Delete gallery image |
| `POST` | `/api/messages` | Public | Submit contact form message |
| `GET` | `/api/messages` | Admin | List contact form messages |
| `DELETE` | `/api/messages/:id` | Admin | Delete contact form message |

## Deploying to Production

- **Single server (Render / Railway / VPS)**: Deploy the project and run `cd backend && npm install && npm start`. Express serves both the HTML/CSS website and `/api/*` automatically.
- **Separate frontend (Netlify/Vercel) & backend (Render/Railway)**: Deploy `backend/` on Render/Railway with the environment variables from `.env.example`, then set `CUSTOM_API_URL` in `../api-config.js` to your deployed backend URL (e.g. `https://your-app.onrender.com/api`).
