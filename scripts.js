// ========================================
// AD CONFIGURATION
// ========================================
const ADS_ENABLED = false;
if (ADS_ENABLED) {
    document.documentElement.style.setProperty('--ads-display', 'block');
}

// ========================================
// WEB WORKER — inline blob
// fast-png is injected as a string so the worker has access to it.
// The worker receives raw file bytes for PNGs and decodes them itself
// (no canvas, no premultiplied alpha). For non-PNG files the main thread
// does a canvas read (always opaque, so no premult corruption) and sends
// the already-extracted RGBA pixel data instead.
// ========================================

function buildWorkerSrc(fastPngUrl) {
    return `
// Load fast-png via importScripts — works on file:// and http:// alike
importScripts(${JSON.stringify(fastPngUrl)});

// ---- helpers ----

// Normalise any fast-png decoded image to a flat Uint8Array where every pixel
// is stored as 4 bytes RGBA, depth-normalised to 8-bit.
function normaliseFastPngToRGBA(decoded) {
    const { data, width, height, channels, depth, palette } = decoded;
    const total = width * height;
    const out   = new Uint8Array(total * 4);
    const scale = depth === 16 ? 1 / 257 : 1; // 65535/255 ≈ 257

    if (palette) {
        // Indexed colour — fast-png already expands palette to RGB in data
        // when we use decode(); treat as RGB.
        for (let i = 0; i < total; i++) {
            out[i*4]   = data[i*3];
            out[i*4+1] = data[i*3+1];
            out[i*4+2] = data[i*3+2];
            out[i*4+3] = 255;
        }
        return out;
    }

    if (depth === 16) {
        // 16-bit: data is Uint16Array (big-endian already swapped by fast-png)
        const d16 = new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2);
        if (channels === 1) {
            for (let i = 0; i < total; i++) {
                const v = Math.round(d16[i] / 257);
                out[i*4] = out[i*4+1] = out[i*4+2] = v;
                out[i*4+3] = 255;
            }
        } else if (channels === 2) {
            for (let i = 0; i < total; i++) {
                const v = Math.round(d16[i*2]   / 257);
                const a = Math.round(d16[i*2+1] / 257);
                out[i*4] = out[i*4+1] = out[i*4+2] = v;
                out[i*4+3] = a;
            }
        } else if (channels === 3) {
            for (let i = 0; i < total; i++) {
                out[i*4]   = Math.round(d16[i*3]   / 257);
                out[i*4+1] = Math.round(d16[i*3+1] / 257);
                out[i*4+2] = Math.round(d16[i*3+2] / 257);
                out[i*4+3] = 255;
            }
        } else { // 4
            for (let i = 0; i < total; i++) {
                out[i*4]   = Math.round(d16[i*4]   / 257);
                out[i*4+1] = Math.round(d16[i*4+1] / 257);
                out[i*4+2] = Math.round(d16[i*4+2] / 257);
                out[i*4+3] = Math.round(d16[i*4+3] / 257);
            }
        }
        return out;
    }

    // 8-bit
    if (channels === 1) {
        for (let i = 0; i < total; i++) {
            out[i*4] = out[i*4+1] = out[i*4+2] = data[i];
            out[i*4+3] = 255;
        }
    } else if (channels === 2) {
        for (let i = 0; i < total; i++) {
            out[i*4] = out[i*4+1] = out[i*4+2] = data[i*2];
            out[i*4+3] = data[i*2+1];
        }
    } else if (channels === 3) {
        for (let i = 0; i < total; i++) {
            out[i*4]   = data[i*3];
            out[i*4+1] = data[i*3+1];
            out[i*4+2] = data[i*3+2];
            out[i*4+3] = 255;
        }
    } else { // 4
        out.set(data);
    }
    return out;
}

// Extract a single channel from a flat RGBA Uint8Array as a Uint8Array
// (one byte per pixel).
function extractChannel(rgba, channelIndex) {
    const pixels = rgba.length / 4;
    const out = new Uint8Array(pixels);
    for (let i = 0; i < pixels; i++) {
        out[i] = rgba[i * 4 + channelIndex];
    }
    return out;
}

// Nearest-neighbour scale of a single-channel Uint8Array.
function scaleChannel(src, sw, sh, dw, dh) {
    const out = new Uint8Array(dw * dh);
    for (let y = 0; y < dh; y++) {
        const sy = Math.floor(y * sh / dh);
        for (let x = 0; x < dw; x++) {
            const sx = Math.floor(x * sw / dw);
            out[y * dw + x] = src[sy * sw + sx];
        }
    }
    return out;
}

// ---- message handler ----

self.onmessage = function(e) {
    const { type } = e.data;

    // ---- decodeImage ----
    // Receives either raw PNG bytes (fileBytes) or already-extracted RGBA
    // pixel data (rgbaData) for non-PNG files.
    if (type === 'decodeImage') {
        const { fileBytes, rgbaData, width, height } = e.data;

        let rgba;
        if (fileBytes) {
            // PNG path — decode with fast-png, no canvas, no premult
            try {
                const decoded = FastPNG.decode(fileBytes);
                rgba = normaliseFastPngToRGBA(decoded);
                // Override width/height from actual decode result
                e.data.width  = decoded.width;
                e.data.height = decoded.height;
            } catch(err) {
                self.postMessage({ type: 'error', message: 'PNG decode failed: ' + err.message });
                return;
            }
        } else {
            // Non-PNG path — main thread already did canvas read
            rgba = new Uint8Array(rgbaData);
        }

        const w = e.data.width;
        const h = e.data.height;

        // Extract each channel as its own single-byte-per-pixel array
        const channels = {
            r: extractChannel(rgba, 0),
            g: extractChannel(rgba, 1),
            b: extractChannel(rgba, 2),
            a: extractChannel(rgba, 3),
        };

        self.postMessage(
            { type: 'imageReady', channels, width: w, height: h },
            [channels.r.buffer, channels.g.buffer, channels.b.buffer, channels.a.buffer]
        );
    }

    // ---- packTexture ----
    // slots: { r, g, b, a } — each either null or { pixels: Uint8Array, width, height }
    // pixels is a single-channel (one byte per pixel) array.
    if (type === 'packTexture') {
        const { slots, targetWidth, targetHeight, encodePng } = e.data;

        // Scale each occupied slot to target dimensions
        const scaled = {};
        for (const [slot, data] of Object.entries(slots)) {
            if (!data) { scaled[slot] = null; continue; }
            scaled[slot] = scaleChannel(
                new Uint8Array(data.pixels),
                data.width, data.height,
                targetWidth, targetHeight
            );
        }

        // Compose final RGBA output (one byte per channel, interleaved)
        const total  = targetWidth * targetHeight;
        const output = new Uint8Array(total * 4);
        for (let i = 0; i < total; i++) {
            output[i*4]   = scaled.r ? scaled.r[i] : 0;
            output[i*4+1] = scaled.g ? scaled.g[i] : 0;
            output[i*4+2] = scaled.b ? scaled.b[i] : 0;
            output[i*4+3] = scaled.a ? scaled.a[i] : 255;
        }

        let pngBytes = null;
        if (encodePng) {
            // Encode directly to PNG bytes — bypasses canvas entirely,
            // no premultiplied alpha corruption possible.
            pngBytes = FastPNG.encode({
                width:    targetWidth,
                height:   targetHeight,
                data:     output,
                channels: 4,
                depth:    8,
            });
        }

        const transferables = [output.buffer];
        if (pngBytes) transferables.push(pngBytes.buffer);

        self.postMessage(
            { type: 'packReady', output, targetWidth, targetHeight, pngBytes },
            transferables
        );
    }
};
`;
}

// ========================================
// MAIN THREAD STATE
// ========================================

let uploadedImages  = [];   // { id, file, width, height, channels: { r,g,b,a: Uint8Array } }
let channelSlots    = { r: null, g: null, b: null, a: null };
let imageIdCounter  = 0;
let packedPngBytes  = null; // Uint8Array from fast-png encode, used for PNG download
let packedRgba      = null; // Uint8Array RGBA, kept for preview & JPEG download
let packedWidth     = 0;
let packedHeight    = 0;
let fastPngUrl      = null;

// DOM
const imageInput       = document.getElementById('imageInput');
const fileCount        = document.querySelector('.file-count');
const imagesSection    = document.getElementById('imagesSection');
const imagesGrid       = document.getElementById('imagesGrid');
const packButton       = document.getElementById('packButton');
const clearAllButton   = document.getElementById('clearAllButton');
const resultSection    = document.getElementById('resultSection');
const outputCanvas     = document.getElementById('outputCanvas');
const resultDimensions = document.getElementById('resultDimensions');
const downloadButton   = document.getElementById('downloadButton');
const outputFormat     = document.getElementById('outputFormat');
const outputSize       = document.getElementById('outputSize');
const jpegQuality      = document.getElementById('jpegQuality');
const qualityGroup     = document.getElementById('qualityGroup');

// ========================================
// WORKER FACTORY — injects fast-png source
// ========================================

function createWorker() {
    const src  = buildWorkerSrc(fastPngUrl);
    const blob = new Blob([src], { type: 'application/javascript' });
    const url  = URL.createObjectURL(blob);
    const w    = new Worker(url);
    URL.revokeObjectURL(url);
    return w;
}

// ========================================
// INIT — load fast-png source first
// ========================================

function init() {
    // Compute the absolute URL of fast-png.js relative to this script.
    // importScripts() inside a blob worker requires an absolute URL.
    fastPngUrl = new URL('fast-png.js', document.baseURI).href;

    imageInput.addEventListener('change', handleImageUpload);
    outputFormat.addEventListener('change', handleFormatChange);
    jpegQuality.addEventListener('input', handleQualityChange);
    packButton.addEventListener('click', packTexture);
    clearAllButton.addEventListener('click', clearAll);
    downloadButton.addEventListener('click', downloadTexture);

    document.querySelectorAll('.channel-toggle').forEach(btn => {
        btn.addEventListener('click', () => {
            updatePreview(btn.dataset.view);
            document.querySelectorAll('.channel-toggle').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
        });
    });

    setupSlotDropzones();
    updateUI();
}

// ========================================
// IMAGE UPLOAD
// ========================================

function handleImageUpload(event) {
    Array.from(event.target.files).forEach(file => {
        if (!file.type.startsWith('image/')) return;
        const isPng = file.type === 'image/png' || file.name.toLowerCase().endsWith('.png');
        if (isPng) {
            loadPng(file);
        } else {
            loadNonPng(file);
        }
    });
}

// PNG path — read raw bytes, let worker decode via fast-png
function loadPng(file) {
    const reader = new FileReader();
    reader.onload = (e) => {
        const fileBytes = new Uint8Array(e.target.result);
        const worker = createWorker();
        worker.onmessage = (ev) => handleImageReady(ev, file, worker);
        worker.postMessage(
            { type: 'decodeImage', fileBytes, width: 0, height: 0 },
            [fileBytes.buffer]
        );
    };
    reader.readAsArrayBuffer(file);
}

// Non-PNG path (JPEG, WebP, etc.) — use canvas to get pixels.
// These formats are always fully opaque (JPEG) or handled correctly
// by the browser, and since they have no meaningful alpha the
// premultiplied-alpha limitation doesn't apply.
function loadNonPng(file) {
    const reader = new FileReader();
    reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
            const canvas = document.createElement('canvas');
            canvas.width  = img.width;
            canvas.height = img.height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0);
            const raw     = ctx.getImageData(0, 0, img.width, img.height);
            const rgbaData = new Uint8Array(raw.data.buffer);

            const worker = createWorker();
            worker.onmessage = (ev) => handleImageReady(ev, file, worker);
            worker.postMessage(
                { type: 'decodeImage', rgbaData, width: img.width, height: img.height },
                [rgbaData.buffer]
            );
        };
        img.src = e.target.result;
    };
    reader.readAsDataURL(file);
}

function handleImageReady(e, file, worker) {
    if (e.data.type === 'error') {
        alert('Failed to decode ' + file.name + ': ' + e.data.message);
        worker.terminate();
        return;
    }
    if (e.data.type !== 'imageReady') return;

    const { channels, width, height } = e.data;
    // Reconstruct Uint8Arrays from transferred buffers
    const ch = {
        r: new Uint8Array(channels.r),
        g: new Uint8Array(channels.g),
        b: new Uint8Array(channels.b),
        a: new Uint8Array(channels.a),
    };

    // Build a thumbnail URL for display using canvas (display only, not used for packing)
    const thumbCanvas = document.createElement('canvas');
    thumbCanvas.width  = width;
    thumbCanvas.height = height;
    const tCtx = thumbCanvas.getContext('2d');
    // Recompose RGBA for thumbnail display
    const thumbRgba = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
        thumbRgba[i*4]   = ch.r[i];
        thumbRgba[i*4+1] = ch.g[i];
        thumbRgba[i*4+2] = ch.b[i];
        thumbRgba[i*4+3] = ch.a[i];
    }
    tCtx.putImageData(new ImageData(thumbRgba, width, height), 0, 0);
    const thumbUrl = thumbCanvas.toDataURL();

    const id = imageIdCounter++;
    uploadedImages.push({ id, file, width, height, channels: ch, thumbUrl });
    renderImagesGrid();
    updateUI();
    worker.terminate();
}

// ========================================
// RENDER IMAGES GRID
// ========================================

function renderImagesGrid() {
    if (uploadedImages.length === 0) {
        imagesSection.style.display = 'none';
        fileCount.textContent = 'No files selected';
        return;
    }

    imagesSection.style.display = 'block';
    fileCount.textContent = `${uploadedImages.length} image${uploadedImages.length > 1 ? 's' : ''} selected`;
    imagesGrid.innerHTML = '';

    uploadedImages.forEach(imageData => {
        const card = document.createElement('div');
        card.className = 'image-card';
        card.dataset.imageId = imageData.id;

        // Build via DOM — prevents XSS from filenames with special characters
        const header = document.createElement('div');
        header.className = 'image-card-header';
        const nameSpan = document.createElement('span');
        nameSpan.className = 'image-name';
        nameSpan.title = imageData.file.name;
        nameSpan.textContent = imageData.file.name;
        const removeBtn = document.createElement('button');
        removeBtn.className = 'image-remove';
        removeBtn.textContent = '\u00d7';
        header.appendChild(nameSpan);
        header.appendChild(removeBtn);

        const preview = document.createElement('div');
        preview.className = 'image-preview';
        const thumb = document.createElement('img');
        thumb.src = imageData.thumbUrl;
        thumb.alt = imageData.file.name;
        preview.appendChild(thumb);

        const channelsDiv = document.createElement('div');
        channelsDiv.className = 'image-channels';
        const chipsDiv = document.createElement('div');
        chipsDiv.className = 'channel-chips';
        ['r', 'g', 'b', 'a'].forEach(ch => {
            const chip = document.createElement('div');
            chip.className = 'channel-chip';
            chip.dataset.imageId = imageData.id;
            chip.dataset.channel = ch;
            chip.textContent = ch.toUpperCase();
            chipsDiv.appendChild(chip);
        });
        channelsDiv.appendChild(chipsDiv);

        card.appendChild(header);
        card.appendChild(preview);
        card.appendChild(channelsDiv);

        removeBtn.addEventListener('click', () => removeImage(imageData.id));
        chipsDiv.querySelectorAll('.channel-chip').forEach(chip => setupChipPointerDrag(chip));

        imagesGrid.appendChild(card);
    });
}

function removeImage(imageId) {
    uploadedImages = uploadedImages.filter(img => img.id !== imageId);
    Object.keys(channelSlots).forEach(slot => {
        if (channelSlots[slot]?.imageId === imageId) clearSlot(slot);
    });
    renderImagesGrid();
    updateUI();
}

// ========================================
// DRAG AND DROP — pointer-event based
// ========================================

let draggedData        = null;
let dragGhost          = null;
let activeSlotHighlight = null;

function createGhost(label) {
    const ghost = document.createElement('div');
    ghost.className = 'channel-chip drag-ghost';
    ghost.textContent = label;
    ghost.style.cssText = `
        position: fixed;
        pointer-events: none;
        z-index: 9999;
        opacity: 0.85;
        transform: translate(-50%, -50%);
        transition: none;
    `;
    document.body.appendChild(ghost);
    return ghost;
}

function getSlotAtPoint(x, y) {
    if (dragGhost) dragGhost.style.display = 'none';
    const el = document.elementFromPoint(x, y);
    if (dragGhost) dragGhost.style.display = '';
    if (!el) return null;
    const dropzone = el.closest('.slot-dropzone');
    return dropzone ? dropzone.dataset.slot : null;
}

function highlightSlot(slot) {
    if (activeSlotHighlight === slot) return;
    clearSlotHighlight();
    if (slot) {
        document.querySelector(`.channel-slot[data-slot="${slot}"]`)?.classList.add('drag-over');
        activeSlotHighlight = slot;
    }
}

function clearSlotHighlight() {
    if (activeSlotHighlight) {
        document.querySelector(`.channel-slot[data-slot="${activeSlotHighlight}"]`)?.classList.remove('drag-over');
        activeSlotHighlight = null;
    }
}

function setupChipPointerDrag(chip) {
    chip.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        draggedData = { imageId: parseInt(chip.dataset.imageId), channel: chip.dataset.channel };
        chip.classList.add('dragging');
        dragGhost = createGhost(chip.textContent);
        dragGhost.style.left = e.clientX + 'px';
        dragGhost.style.top  = e.clientY + 'px';
        chip.setPointerCapture(e.pointerId);
    });

    chip.addEventListener('pointermove', (e) => {
        if (!draggedData) return;
        dragGhost.style.left = e.clientX + 'px';
        dragGhost.style.top  = e.clientY + 'px';
        highlightSlot(getSlotAtPoint(e.clientX, e.clientY));
    });

    chip.addEventListener('pointerup', (e) => {
        if (!draggedData) return;
        const slot = getSlotAtPoint(e.clientX, e.clientY);
        if (slot) assignChannelToSlot(draggedData.imageId, draggedData.channel, slot);
        chip.classList.remove('dragging');
        dragGhost.remove();
        dragGhost = null;
        clearSlotHighlight();
        draggedData = null;
    });

    chip.addEventListener('pointercancel', () => {
        if (!draggedData) return;
        chip.classList.remove('dragging');
        if (dragGhost) { dragGhost.remove(); dragGhost = null; }
        clearSlotHighlight();
        draggedData = null;
    });
}

// ========================================
// SLOT MANAGEMENT
// ========================================

function setupSlotDropzones() {
    ['r', 'g', 'b', 'a'].forEach(slot => {
        document.querySelector(`.slot-clear[data-slot="${slot}"]`)
            .addEventListener('click', () => clearSlot(slot));
    });
}

function assignChannelToSlot(imageId, sourceChannel, targetSlot) {
    const imageData = uploadedImages.find(img => img.id === imageId);
    if (!imageData) return;

    channelSlots[targetSlot] = {
        imageId,
        sourceChannel,
        // Store the single-channel pixel array directly — no RGBA overhead
        pixels:    imageData.channels[sourceChannel],
        imageName: imageData.file.name,
        width:     imageData.width,
        height:    imageData.height,
    };

    renderSlot(targetSlot);
    updateUI();
}

function renderSlot(slot) {
    const slotData  = channelSlots[slot];
    const dropzone  = document.querySelector(`.slot-dropzone[data-slot="${slot}"]`);
    const placeholder = dropzone.querySelector('.slot-placeholder');
    const content   = dropzone.querySelector('.slot-content');
    const canvas    = content.querySelector('.slot-canvas');
    const info      = content.querySelector('.slot-info');
    const clearBtn  = document.querySelector(`.slot-clear[data-slot="${slot}"]`);

    if (!slotData) return;

    placeholder.style.display = 'none';
    content.style.display = 'flex';
    clearBtn.style.display = 'flex';

    // Render the single-channel data as a greyscale RGBA image for display
    const { pixels, width, height } = slotData;
    canvas.width  = width;
    canvas.height = height;
    const rgbaDisplay = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
        const v = pixels[i];
        rgbaDisplay[i*4]   = v;
        rgbaDisplay[i*4+1] = v;
        rgbaDisplay[i*4+2] = v;
        rgbaDisplay[i*4+3] = 255;
    }
    canvas.getContext('2d').putImageData(new ImageData(rgbaDisplay, width, height), 0, 0);
    info.textContent = `${slotData.imageName} (${slotData.sourceChannel.toUpperCase()}) \u2022 ${width} \u00d7 ${height}`;
}

function clearSlot(slot) {
    channelSlots[slot] = null;
    const dropzone = document.querySelector(`.slot-dropzone[data-slot="${slot}"]`);
    dropzone.querySelector('.slot-placeholder').style.display = 'flex';
    dropzone.querySelector('.slot-content').style.display = 'none';
    document.querySelector(`.slot-clear[data-slot="${slot}"]`).style.display = 'none';
    updateUI();
}

// ========================================
// UI
// ========================================

function updateUI() {
    const hasSlots = Object.values(channelSlots).some(s => s !== null);
    packButton.disabled    = !hasSlots;
    clearAllButton.disabled = uploadedImages.length === 0 && !hasSlots;
}

function clearAll() {
    uploadedImages  = [];
    channelSlots    = { r: null, g: null, b: null, a: null };
    packedPngBytes  = null;
    packedRgba      = null;
    imageInput.value = '';
    ['r', 'g', 'b', 'a'].forEach(clearSlot);
    renderImagesGrid();
    updateUI();
    resultSection.style.display = 'none';
}

function handleFormatChange() {
    qualityGroup.style.display = outputFormat.value === 'jpg' ? 'block' : 'none';
}

function handleQualityChange() {
    document.querySelector('.quality-value').textContent = `${jpegQuality.value}%`;
}

// ========================================
// TEXTURE PACKING
// ========================================

const PACK_BTN_HTML = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg> Pack Texture`;

function packTexture() {
    let targetWidth, targetHeight;
    if (outputSize.value === 'original') {
        const filled = Object.values(channelSlots).filter(Boolean);
        targetWidth  = Math.max(...filled.map(s => s.width));
        targetHeight = Math.max(...filled.map(s => s.height));
    } else {
        const size = parseInt(outputSize.value);
        targetWidth = targetHeight = size;
    }

    packButton.disabled  = true;
    packButton.textContent = 'Packing\u2026';

    const slots = {};
    const transferables = [];
    for (const [slot, data] of Object.entries(channelSlots)) {
        if (data) {
            // Copy the single-channel Uint8Array so we can transfer its buffer
            const copy = new Uint8Array(data.pixels);
            slots[slot] = { pixels: copy.buffer, width: data.width, height: data.height };
            transferables.push(copy.buffer);
        } else {
            slots[slot] = null;
        }
    }

    const encodePng = outputFormat.value === 'png';
    const worker = createWorker();
    worker.onmessage = (e) => {
        if (e.data.type !== 'packReady') return;
        const { output, targetWidth: tw, targetHeight: th, pngBytes } = e.data;

        packedRgba   = new Uint8Array(output);
        packedWidth  = tw;
        packedHeight = th;
        packedPngBytes = pngBytes ? new Uint8Array(pngBytes) : null;

        // Display on canvas — only used for preview, not for the actual download
        outputCanvas.width  = tw;
        outputCanvas.height = th;
        const ctx = outputCanvas.getContext('2d');
        ctx.putImageData(new ImageData(new Uint8ClampedArray(packedRgba.buffer), tw, th), 0, 0);

        showResult(tw, th);
        packButton.disabled = false;
        packButton.innerHTML = PACK_BTN_HTML;
        worker.terminate();
    };

    worker.postMessage({ type: 'packTexture', slots, targetWidth, targetHeight, encodePng }, transferables);
}

function showResult(width, height) {
    resultDimensions.textContent = `${width} \u00d7 ${height}`;
    resultSection.style.display = 'block';
    resultSection.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    updatePreview('rgba');
    document.querySelectorAll('.channel-toggle').forEach(b => b.classList.remove('active'));
    document.querySelector('.channel-toggle[data-view="rgba"]').classList.add('active');
}

// ========================================
// PREVIEW — reads from packedRgba (clean, no canvas corruption)
// ========================================

function updatePreview(view) {
    if (!packedRgba) return;
    const ctx = outputCanvas.getContext('2d');
    const display = new Uint8ClampedArray(packedRgba.length);

    if (view === 'rgba') {
        display.set(packedRgba);
    } else {
        const off = { r: 0, g: 1, b: 2, a: 3 }[view];
        const total = packedRgba.length / 4;
        for (let i = 0; i < total; i++) {
            const v = packedRgba[i * 4 + off];
            display[i*4]   = v;
            display[i*4+1] = v;
            display[i*4+2] = v;
            display[i*4+3] = 255;
        }
    }

    ctx.putImageData(new ImageData(display, packedWidth, packedHeight), 0, 0);
}

// ========================================
// DOWNLOAD
// ========================================

function downloadTexture() {
    if (!packedRgba) return;
    const timestamp = Date.now();

    if (outputFormat.value === 'png') {
        // Use the fast-png encoded bytes directly — bit-perfect, no canvas involved
        if (!packedPngBytes) {
            alert('PNG data not ready. Please pack the texture again.');
            return;
        }
        const blob = new Blob([packedPngBytes], { type: 'image/png' });
        const url  = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href     = url;
        link.download = `packed-texture-${timestamp}.png`;
        link.click();
        URL.revokeObjectURL(url);
    } else {
        // JPEG — warn if alpha slot is in use since JPEG drops it
        if (channelSlots.a !== null) {
            const proceed = confirm(
                'Warning: You have an Alpha channel assigned, but JPEG does not support transparency.\n\n' +
                'The Alpha channel data will be lost in the exported file.\n\n' +
                'Click OK to export anyway, or Cancel to switch to PNG.'
            );
            if (!proceed) return;
        }
        // Write clean packedRgba to canvas for JPEG encoding
        const ctx = outputCanvas.getContext('2d');
        ctx.putImageData(new ImageData(new Uint8ClampedArray(packedRgba.buffer), packedWidth, packedHeight), 0, 0);
        const link = document.createElement('a');
        link.href     = outputCanvas.toDataURL('image/jpeg', jpegQuality.value / 100);
        link.download = `packed-texture-${timestamp}.jpg`;
        link.click();
        // Restore current preview
        const activeToggle = document.querySelector('.channel-toggle.active');
        if (activeToggle) updatePreview(activeToggle.dataset.view);
    }
}

// ========================================
// START
// ========================================

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}

// ========================================
// ADS (if enabled)
// ========================================
if (ADS_ENABLED) {
    function loadAdScript() {
        console.log('Ads enabled — load your ad provider script here');
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', loadAdScript);
    } else {
        loadAdScript();
    }
}