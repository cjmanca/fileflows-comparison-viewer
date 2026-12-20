# FileFlows Comparison Viewer

Inspect an encode before deciding whether to keep it. The viewer lets you compare still frames from the original and encoded files at matching points, zoom in on details, and see how much space the encode saved.

## Compare an encode

1. Search the comparison list, or choose **Browse** to open a show, season, or movie. With Sonarr or Radarr connected, you’ll see posters and titles. Season folders group comparisons by episode and show the episode name when available.
2. Select a comparison and choose a timestamp above the image. New comparisons appear automatically after FileFlows finishes exporting them.
3. Choose **Side by side** to see both frames, **Split slider** to drag a divider across them, or **Difference** to highlight pixel changes. Choose **Original** or **Encoded** to inspect either frame on its own.
4. Scroll over a detail to zoom around it, or drag to pan. Use **Fit** to see the full frame and **1:1 pixels** to inspect fine details. Double-click a comparison or its image to enter fullscreen.

The header breadcrumb opens any folder in the current comparison’s Browse path. Use your browser’s **Back** and **Forward** buttons to retrace your steps. The viewer remembers your comparison mode, split position, and windowed zoom in your browser.

| Key | Action |
| --- | --- |
| **Space** | Cycle Side by side, Split slider, and Difference. From Original or Encoded, go to Split slider. |
| **A** / **B** | Show Original / Encoded. |
| **F** / **1** | Fit the image / use 1:1 pixel scale. |
| **←** / **→** | Go to the previous / next timestamp. |
| **Esc** | Exit fullscreen first, or switch between Browse and the viewer. |

## Install from GitHub Container Registry

Use the published image `ghcr.io/cjmanca/fileflows-comparison-viewer:latest`. On your Docker host, save this as `compose.yaml` in a dedicated folder.

```yaml
services:
  comparison-viewer:
    image: ghcr.io/cjmanca/fileflows-comparison-viewer:latest
    restart: unless-stopped
    user: "${PUID:-99}:${PGID:-100}"
    ports:
      - "8097:8080"
    volumes:
      - "/mnt/user/data/comparisons:/data/comparisons"
    environment:
      SONARR_URL: "${SONARR_URL:-}"
      SONARR_API_KEY: "${SONARR_API_KEY:-}"
      RADARR_URL: "${RADARR_URL:-}"
      RADARR_API_KEY: "${RADARR_API_KEY:-}"
```

- Create the comparisons folder on your host. Change `/mnt/user/data/comparisons` to the folder where FileFlows exports comparisons if you use a different location. The viewer and FileFlows both need write access. If needed, set `PUID` and `PGID` in a `.env` file to a user and group that can write there.
- From the folder containing `compose.yaml`, run `docker compose up -d --pull always`. Run the same command to install updates. Keep the same folder mapping when updating so your comparisons and cleanup settings carry over. [Docker Compose documentation](https://docs.docker.com/reference/cli/docker/compose/up/)
- Open `http://YOUR-DOCKER-HOST:8097` in your browser. Keep the viewer on a trusted network because anyone who can open it can delete comparisons.

If Docker asks you to sign in, follow GitHub’s instructions for pulling from the registry. [GitHub Container Registry documentation](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)

### Connect FileFlows

If FileFlows already exports comparisons to the folder you mounted, you can open those comparisons now.

1. In your flow, store the original duration in `OriginalDuration` before encoding. Add a Function after encoding and the size-savings check, then paste in the [FileFlows comparison function](fileflows-function.js).
2. Set `mediaRoot` to your media library and `comparisonsRoot` to your export folder, using the paths FileFlows sees. The defaults are `/data/media` and `/data/comparisons`. With the Unraid mapping above, mounting `/mnt/user/data` at `/data` in FileFlows makes the two containers share the same export folder.
3. Give the Function two outputs and connect both to the next step in your flow. Output 1 means it exported a comparison. Output 2 means it skipped the export or encountered an error. Run one encode and look for it in the viewer.

If a comparison is missing, check that the FileFlows export finished and that both containers can see the same export folder. If the Function used output 2, check the FileFlows job log.

### Add Sonarr or Radarr posters and titles

For either service, add its URL and API key to a `.env` file next to `compose.yaml`. Use addresses the Docker container can reach, and include the service’s URL base if it has one.

```dotenv
SONARR_URL=http://YOUR-SONARR-HOST:8989
SONARR_API_KEY=your-sonarr-api-key
RADARR_URL=http://YOUR-RADARR-HOST:7878
RADARR_API_KEY=your-radarr-api-key
```

Run `docker compose up -d` to apply the settings. The viewer uses filenames and folders when metadata is unavailable.

## Clean up old comparisons

Open **Retention & cleanup** to set how long to keep exports. Automatic deletion starts disabled. Use **Prune now** to preview and confirm deletion of expired comparisons, or open a single comparison and choose **Delete comparison**. Cleanup deletes exported comparisons only.
