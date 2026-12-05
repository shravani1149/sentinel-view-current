# Sentinel View

## Deploy the frontend to Vercel

Import this project into Vercel and set the project root to the directory containing `package.json`. Use these build settings:

- Framework preset: Vite
- Build command: `npm run build`
- Output directory: `dist`
- Install command: `npm install`

The included `vercel.json` sends app routes to `index.html` for SPA navigation.

## Backend requirement

Vercel hosts the frontend only. The Flask backend in `backend/` runs long-lived video-processing threads, streams video, writes uploaded files, and loads large YOLO models; it needs a separate persistent server and is not suitable for Vercel Functions as currently implemented.

Deploy the backend to a host that supports the required Python packages, model files, persistent processing, and video streaming. Then add `VITE_API_BASE` in the Vercel project's Environment Variables, set to the backend's public base URL (for example, `https://api.example.com`, with no trailing slash). Redeploy after setting it. The backend must allow requests from the deployed frontend origin.

Without a deployed backend and `VITE_API_BASE`, the frontend can load on Vercel but its live data, uploads, and video processing will not work.
