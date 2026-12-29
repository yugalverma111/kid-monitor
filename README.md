# KidMonitor (v5.3) — Works Anywhere (Cloud HTTPS/WSS or Local Mac)

Deploy once to **Render** or **Railway** so monitoring works over 4G/5G mobile data anywhere without keeping your MacBook on, **or** run locally via `./start-server.sh`.

## Option A: Deploy to Render / Railway (4G/5G Anywhere)
1. Push this `kid-monitor/` folder to a private GitHub repository.
2. **Render**: Go to **New → Blueprint** (it auto-detects [`render.yaml`](./render.yaml) & [`Dockerfile`](./Dockerfile)). Set your `ADMIN_PASSWORD` when prompted.
   - **Railway**: Go to **New Project → Deploy from GitHub Repo** (auto-detects [`Dockerfile`](./Dockerfile)). Set `ADMIN_EMAIL` and `ADMIN_PASSWORD` environment variables, and attach a Volume at `/data` with `DATA_DIR=/data` for persistent SQLite storage.
3. Copy your live HTTPS URL (e.g. `https://kidmonitor-server.onrender.com`).
4. Build your locked-in APK (hides the Server URL box completely — asks only for the 6-digit pairing code!):
   ```bash
   ./build-apk.sh -PSERVER_URL=https://kidmonitor-server.onrender.com
   ```
   *(Or edit `defaultServerUrl` directly at the top of `kid-app/app/build.gradle`.)*
5. Grab the fresh `KidMonitor_v5.3_*.apk` from **`~/Desktop/android apk/`** and sideload onto the Samsung Galaxy S23 FE!

> **Note on Render Free Tier:** Free services spin down after inactivity and use ephemeral local storage (SQLite resets on restart/redeploy). For permanent device history across restarts, attach a Render Persistent Disk (`DATA_DIR=/var/data`) or deploy on Railway with a Volume.

## Option B: Run Locally on MacBook Wi-Fi
```bash
./start-server.sh
```
Default local admin account: `admin@kidmonitor.local` / `admin123`.
