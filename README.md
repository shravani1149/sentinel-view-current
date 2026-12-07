# Sentinel View

CrowdSense is a crowd-monitoring application with a Vite/React frontend and a Flask/YOLO backend.

## Live deployment

- **Frontend:** https://sentinel-view2.vercel.app
- **Backend health:** https://sentinel-view-current-backend.onrender.com/health
- **GitHub repository:** https://github.com/shravani1149/sentinel-view-current

The backend health URL should return JSON with `"status": "healthy"`.

## Deploying updates

The Vercel project and Render backend are connected to the `main` branch of this repository. To publish changes:

1. Commit and push the changes to `main`.
2. Check the latest deployment in Vercel and the latest event in Render.
3. Wait until Vercel shows **Ready** and Render shows **Live** or **Deployed**.

### Vercel frontend

Vercel builds the frontend from the repository root, where `package.json` is located.

- Framework: Vite
- Build command: `npm run build`
- Output directory: `dist`
- Environment variable: `VITE_API_BASE=https://sentinel-view-current-backend.onrender.com`

Set `VITE_API_BASE` in the Vercel project’s Environment Variables without a trailing slash or `/api` suffix. Redeploy after changing it. The included `vercel.json` sends app routes to `index.html` for SPA navigation.

### Render backend

The existing Render service is `sentinel-view-current-backend`. It runs the Flask backend from the `backend` directory using its `Dockerfile`. Do not create another Render service for this deployment.

The backend keeps processing state in memory, streams video, and loads YOLO models. Keep it to a single instance. Render’s free service may sleep while idle, and CPU inference may be slow or exceed its available resources.

## Local development

Run the frontend from the project root:

```powershell
npm.cmd install
npm.cmd run dev

```
#Teammate
Sanju Khandelwal
