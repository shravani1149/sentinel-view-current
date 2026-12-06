# Sentinel View

## Deploy to Vercel and Render

Deploy the Flask API to Render first, then deploy the frontend to Vercel. Both platforms should use the same Git repository.

### Render API

The included `render.yaml` defines the Python web service. In Render, create a Blueprint from the repository and deploy `sentinel-view-api`. Its health check is `/health`; after deployment, copy the service's public URL.

The backend runs one Gunicorn worker because its processing state is held in memory. The free Render plan may sleep while idle and has limited CPU/memory, so model inference can be slow or exceed its resources.

### Vercel frontend

Import the same repository into Vercel and set the project root to the directory containing `package.json`. Use the Vite preset, `npm install`, `npm run build`, and `dist` as the output directory. The included `vercel.json` sends app routes to `index.html` for SPA navigation.

In Vercel's Environment Variables, set `VITE_API_BASE` to the Render service's public URL, without a trailing slash or `/api` suffix (for example, `https://sentinel-view-api.onrender.com`). Redeploy the frontend after setting it. The backend must allow requests from the deployed frontend origin.

Without the Render API and `VITE_API_BASE`, the frontend can load on Vercel but its live data, uploads, and video processing will not work. The backend downloads the lightweight YOLOv8n weights when no local weights are present.

## Live camera performance

The browser keeps the camera preview live and sends small, sequential frame samples to the backend's `/frame` endpoint for detection; these samples are not saved as uploaded media. The fast path uses the lightweight YOLOv8n model and a single inference pass. A free CPU backend still has limited processing capacity, so detection updates arrive at the backend's processing rate rather than at the camera's full frame rate. For lower latency, run the backend on a machine with a GPU or a higher-performance CPU.
