# Encode comparison viewer for FileFlows

A LAN-only comparison viewer for native-resolution still frames. The viewer uses a built-in SQLite database and needs no separate database service, npm dependencies, GPU, or media-library mount. FileFlows exports independent PNG pairs and a manifest to a shared directory. The viewer indexes completed manifests.

## Install on Unraid

1. Create `/mnt/user/data/comparisons` (assuming the Unraid data share is mounted as `/data` in FileFlows). Create a separate application directory, e.g. `/mnt/user/appdata/comparison-viewer`, and extract all files there. If your actual host mapping is different, adjust the Compose bind mount.
2. FileFlows must have read/write access to `/data/comparisons`. If you already map `/mnt/user/data` to `/data`, no new FileFlows mount is required. Otherwise map the host comparison directory to `/data/comparisons`. Set `mediaRoot` at the top of the function to the common media root inside the processing container (default `/data/media`; change to `/data` if originals are directly under `/data/tv-shows`, `/data/movies`, etc.). Keep `comparisonsRoot` as `/data/comparisons`, or adjust both mounts accordingly. Extra processing agents need matching access.
3. From the Unraid terminal:

   ```sh
   cd /mnt/user/appdata/comparison-viewer
   docker compose up -d --build
   ```

   Change port 8097 in compose.yaml if occupied. Set the bind mount to match the actual share. The Compose service defaults to nonroot UID/GID 99:100 (Unraid nobody:users). Set PUID and PGID in a .env file or modify the Compose user setting to match the ownership/permissions of your comparison files. The comparison bind mount must be read/write for retention settings and deletions. The container root filesystem remains read-only. Do not use privileged mode.
4. Open `http://YOUR-UNRAID-IP:8097` from the LAN. Completed comparisons appear automatically. The viewer checks every 15 seconds while its tab is visible and checks again when you return to it. The comparison list loads nearby rows as you scroll, and search covers the whole library.

The database persists as `/data/comparisons/.viewer-index.sqlite` in the container's comparison mount. Set `COMPARISON_DB` to a file on another writable mounted volume to store it elsewhere. The viewer reconciles the full folder tree on startup and every 24 hours. Between scans it watches folders for published manifests and directory changes. Refresh, Browse, search, and retention previews read the database. If the mount misses filesystem notifications, the next daily scan catches up.

### Sonarr and Radarr metadata

Set the variables for either or both services in your Compose `.env` file or in the viewer container's environment. Use URLs reachable from the viewer container and include any configured URL base such as `/sonarr`.

```dotenv
SONARR_URL=http://YOUR-UNRAID-IP:8989
SONARR_API_KEY=your-sonarr-api-key
RADARR_URL=http://YOUR-UNRAID-IP:7878
RADARR_API_KEY=your-radarr-api-key
```

Recreate the viewer with `docker compose up -d --build` after changing the variables. The viewer uses the API keys server-side and serves posters through the viewer URL. Browse works with folder names when metadata is missing. The viewer matches media using the original path in the comparison manifest, or the comparison folder path for older exports. Different mount roots work when the media folder suffix still matches.

IMPORTANT: The viewer has no built-in user authentication; anyone who can access it can delete comparisons or change retention settings. Keep it on a trusted LAN only, or protect it with authenticated Nginx Proxy Manager access and block direct untrusted access to port 8097. Mutation endpoints require a same-origin JSON request with a custom header; this prevents ordinary browser cross-origin requests but is not user authentication.

## FileFlows changes (based on your Standard Processing flow)

Keep the initial Store Original Duration function (which sets OriginalDuration). Replace the existing Generate Comparison Images Function's code with the complete contents of `fileflows-function.js`. It needs two outputs:
- Output 1: at least one complete comparison pair exported.
- Output 2: comparison skipped or failed.

Both outputs should connect to your existing audio processing branch. Remove/bypass the five Log Image elements. Leave the comparison at its current place after video size/savings checks, before the audio stage. It does not set or change the working file.

The exporter writes five timestamp-matched pairs at 15%, 32.5%, 50%, 67.5%, and 85% of the shorter reported duration. It never rescales either PNG; FFmpeg decodes the first non-attached video stream, saves the first available frame after the seek as 8-bit RGB PNG and keeps its decoded frame dimensions (subject to FFmpeg automatic rotation). One failed pair does not suppress the remaining pairs. A completed manifest is atomically renamed into place once the attempts finish. Partial directories without a manifest are ignored. The displayed size reduction is measured at this stage, before any later audio re-encoding.

Job directory format (example with mediaRoot = /data/media):

```
/data/comparisons/tv-shows/One Piece/Season 01/One Piece - S01E02 -- a1b2c3d4/
    manifest.json
    original-1.png
    encoded-1.png
    ...
```

## Inspecting frames

Choose **Browse** to navigate through library folders, shows, seasons, and movies. Matched shows and movies display their catalog title, release year, and poster when available. Season folders group comparisons by episode number and show the episode title when Sonarr provides it. Select a comparison to open it in the viewer. The breadcrumb in the header links to Browse folders from either view. Press **Escape** to switch between Browse and the viewer. The browser's Back and Forward buttons retrace folders and comparisons.

Select a job and timestamp. Folders mirror the original path relative to mediaRoot. Each leaf uses the original filename and an 8-character GUID suffix (full GUID if the short name already exists). The viewer recursively discovers manifests, including v1 GUID-only and v2 flat named directories, within the mounted comparison root. To upgrade, replace the app files, check compose.yaml host mapping, rebuild with docker compose up -d --build, and replace the FileFlows Function code. If the old root was a separate share, move/copy old job folders to the new comparison root if you want them to remain visible; nothing is migrated automatically. Existing job folder names do not require change. Side-by-side, split slider, original, encoded and absolute RGB difference modes share a viewport. Drag to pan and scroll to zoom. Use 1:1 to map one source image pixel to one physical canvas device pixel (rather than one CSS pixel). Raw PNG links open the actual files without server resizing. Mismatched encoded dimensions are scaled to the original for alignment in the comparison view; a warning is displayed and the raw encoded file remains unmodified.

Space cycles Side by side, Split slider, and Difference. Other shortcuts include A / B, F (fit), 1 (native pixel scale), and left/right arrow (samples). Browser and monitor color management still apply.

## Retention and deletion (v4)

- Select **Retention & cleanup** in the top toolbar.
- Set a retention period in whole hours, days, or weeks. By default, automatic deletion is disabled and the period is 30 days. Check the automatic option and save to enable it. The viewer checks at startup and every hour; saving settings does not immediately delete anything.
- Select **Prune now** to preview how many completed jobs are past the saved retention period and explicitly confirm permanent deletion. This also works with automatic pruning disabled.
- Select an individual job and click **Delete comparison**. Confirm the movie/episode name and job path. This removes all frames and the manifest for the selected job, not the original or transcoded media file.
- The age is the creation timestamp in each completed job's manifest, not the directory last-modified time. Unfinished jobs and invalid timestamps are skipped for automatic cleanup. Unexpected contents, symlinks, and noncanonical paths are refused. Empty parent folders remain. Failed deletions appear in the cleanup result and container log. Manual deletion also refuses directories containing unexpected files.
- Settings are saved atomically in `/data/comparisons/.viewer-settings.json` on the host-mounted comparison share. They survive container restarts and rebuilds. Last pruning result is held in memory and resets when the viewer restarts. The comparison data and settings share must be writable by the configured container user.
- Upgrade: replace the app files (including compose.yaml), then run `docker compose up -d --build`. No FileFlows function change is necessary when upgrading from v3.

## Important limitations

- This is an SDR inspection tool, not an HDR-reference monitor. HDR/Dolby Vision needs a deliberate common tone mapping policy and appropriate color management; the supplied extractor exports 8-bit RGB without explicit HDR tone mapping.
- Both seeks use the same timestamp; this is not a content-based or frame-perfect aligner. Deinterlacing, IVTC, changed timestamps or edits can result in mismatched frames. In that case align before interpreting differences.
- Difference mode is a rendered RGB absolute difference, not a VMAF/SSIM metric. Use 1:1 or higher for actual pixel inspection; at reduced scale it reflects the scaled previews.
- No video playback, approval/rejection, or VMAF calculation. Compare storage usage before enabling this on your full library: ten full-resolution PNGs can be substantial. Deletions are permanent, not sent to a trash/recycle bin. Incomplete export directories are deliberately excluded from pruning and can be reviewed separately.
- Node HTTP routes, recursive discovery, named/legacy path support, image byte preservation, deletion/pruning behavior and settings persistence, and JavaScript syntax were tested locally with disposable test files. Actual FileFlows Jint execution, Docker image build, and browser interaction were not validated in the target environment. Test on a copy of a single file before enabling bulk processing. If output 2 is triggered, inspect the FileFlows log for exporter exceptions.
