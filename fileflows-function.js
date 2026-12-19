// Export native-size comparison pairs. Two outputs: exported / skipped or failed.
// Set these to the paths as seen INSIDE the FileFlows processing container.
const mediaRoot = '/data/media';
const comparisonsRoot = '/data/comparisons';
const positions = [0.15, 0.325, 0.50, 0.675, 0.85];
const duration = Number(Variables.OriginalDuration);
const original = String(Variables.file.Orig.FullName);
const encoded = String(Variables.file.FullName);
let outputCode = 2;

try {
    if (original !== encoded && Number.isFinite(duration) && duration > 0) {
        const id = String(Flow.NewGuid()).replace(/[{}]/g, '');
        const title = String(System.IO.Path.GetFileName(original));
        const prefix = mediaRoot.replace(/\/+$/, '') + '/';
        if (!original.startsWith(prefix)) {
            throw new Error('Original file is outside configured mediaRoot: ' +
                mediaRoot + ' (original: ' + original + ')');
        }
        const relativePath = original.substring(prefix.length);
        const parts = relativePath.split('/');
        parts.pop();
        const parentParts = [];
        for (const part of parts) {
            if (!part || part === '.' || part === '..')
                throw new Error('Invalid relative path: ' + relativePath);
            // Preserve normal media paths; sanitize only Windows-invalid characters.
            let safePart = part.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '');
            if (!safePart) safePart = '_';
            if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(safePart)) safePart = '_' + safePart;
            parentParts.push(safePart);
        }

        // Keep readable names, strip characters invalid on Windows/SMB,
        // and stay within the UTF-8 filesystem component length limit.
        const safeTitle = String(System.IO.Path.GetFileNameWithoutExtension(original))
            .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
            .replace(/[. ]+$/g, '');
        let label = '';
        let byteCount = 0;
        for (const ch of safeTitle) {
            const cp = ch.codePointAt(0);
            const bytes = cp <= 0x7f ? 1 : (cp <= 0x7ff ? 2 : (cp <= 0xffff ? 3 : 4));
            if (byteCount + bytes > 170) break;
            label += ch;
            byteCount += bytes;
        }
        label = label.trim().replace(/[. ]+$/g, '') || 'Untitled';
        const base = comparisonsRoot.replace(/\/+$/, '') +
            (parentParts.length ? '/' + parentParts.join('/') : '') + '/';
        // Short suffix for readability; retain full UUID on collision.
        const shortId = id.replace(/-/g, '').substring(0, 8);
        let dir = base + label + ' -- ' + shortId;
        if (System.IO.Directory.Exists(dir)) dir = base + label + ' -- ' + id;

        Flow.CreateDirectoryIfNotExists(dir);
        const ffmpeg = Flow.GetToolPath('ffmpeg');
        const currentDuration = Number(Variables["video.Duration"]);
        const commonDuration = Number.isFinite(currentDuration) && currentDuration > 0
            ? Math.min(duration, currentDuration) : duration;
        const samples = [];

        for (let i = 0; i < positions.length; i++) {
            const timestamp = (commonDuration * positions[i]).toFixed(3);
            const originalName = 'original-' + (i + 1) + '.png';
            const encodedName = 'encoded-' + (i + 1) + '.png';
            const sources = [original, encoded];
            const filenames = [originalName, encodedName];
            let success = true;

            for (let j = 0; j < sources.length; j++) {
                const output = dir + '/' + filenames[j];
                const result = Flow.Execute({
                    command: ffmpeg,
                    argumentList: [
                        '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
                        '-ss', timestamp, '-i', sources[j],
                        '-map', '0:V:0', '-frames:v', '1',
                        '-pix_fmt', 'rgb24', '-update', '1', output
                    ],
                    timeout: 120
                });
                if (!result.completed || result.exitCode !== 0 ||
                    !System.IO.File.Exists(output)) {
                    Logger.WLog('Comparison extraction failed at ' + timestamp +
                        's: ' + result.standardError);
                    success = false;
                    break;
                }
            }
            if (success) {
                samples.push({timestamp:Number(timestamp), original:originalName, encoded:encodedName});
                Logger.ILog('Comparison generated at ' + timestamp + 's');
            }
        }
        if (samples.length > 0) {
            const originalInfo = new System.IO.FileInfo(original);
            const encodedInfo = new System.IO.FileInfo(encoded);
            const meta = {
                title: title,
                relativePath: relativePath,
                created: new Date().toISOString(),
                originalBytes: Number(originalInfo.Length),
                encodedBytes: Number(encodedInfo.Length),
                originalDuration: duration,
                encodedDuration: Number.isFinite(currentDuration) ? currentDuration : null,
                samples: samples,
                note: 'SDR RGB previews; HDR/Dolby Vision is not explicitly tone-mapped. Timestamp matches may be imperfect after frame-rate or timing changes. Encoded size is before later audio processing.'
            };
            System.IO.File.WriteAllText(dir + '/manifest.tmp', JSON.stringify(meta));
            System.IO.File.Move(dir + '/manifest.tmp', dir + '/manifest.json');
            Logger.ILog('Comparison images saved to: ' + dir);
            outputCode = 1;
        }
    }
} catch (e) {
    Logger.WLog('Comparison export failed: ' + e);
}
return outputCode;
