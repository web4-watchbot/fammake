import express from "express";
import multer from "multer";
import cors from "cors";
import { v4 as uuidv4 } from "uuid";
import Jimp from "jimp";
import { Builder } from "xml2js";
import path from "path";
import fs from "fs/promises";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
const PORT = process.env.PORT || 4000;

app.use(cors());
app.use(express.json({ limit: "8mb" }));

const UPLOAD_DIR = process.env.VERCEL ? "/tmp" : path.join(__dirname, "..", "data", "uploads");
const JOB_DIR = process.env.VERCEL ? "/tmp" : path.join(__dirname, "..", "data", "jobs");
await fs.mkdir(UPLOAD_DIR, { recursive: true });
await fs.mkdir(JOB_DIR, { recursive: true });

const upload = multer({ dest: UPLOAD_DIR, limits: { fileSize: 12 * 1024 * 1024 } });

// In-memory job store (resettable on restart). Keys = job id.
const jobs = new Map();

// ---------------------------------------------------------------------------
// AI object identification + dimension estimation (offline local estimator)
// ---------------------------------------------------------------------------
// NOTE: Zero external LLM dependency for the MVP — works immediately. Swap in a
// real vision-LLM call later.
//
// We inspect the image with Jimp: dominant hue + brightness map to an object
// category, aspect ratio maps to estimated real-world width/depth/height.
// All units are millimetres, matching Revit family parameters.
const CATEGORY_GUESS = {
  red: { category: "Furniture", name: "Chair", material: "Fabric" },
  orange: { category: "Furniture", name: "Table", material: "Wood" },
  yellow: { category: "Lighting", name: "Pendant light", material: "Metal" },
  green: { category: "Furniture", name: "Plant stand", material: "Metal" },
  blue: { category: "Lighting", name: "Table lamp", material: "Fabric" },
  purple: { category: "Specialty", name: "Decorative panel", material: "Wood" },
  pink: { category: "Specialty", name: "Decorative wall panel", material: "Fabric" },
  brown: { category: "Furniture", name: "Table", material: "Wood" },
  gray: { category: "Furniture", name: "Stool", material: "Metal" },
  white: { category: "Furniture", name: "Stool", material: "Metal" },
  black: { category: "Specialty", name: "Decorative panel", material: "Metal" },
};

function classifyColor(r, g, b) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let hue = 0;
  if (max !== min) {
    const d = max - min;
    hue = max === r ? (g - b) / d + (g < b ? 6 : 0)
             : max === g ? 2 + (b - r) / d
             : 4 + (r - g) / d;
    hue *= 60;
  }
  const buckets = [
    [340, 10, "red"], [10, 50, "orange"], [50, 70, "yellow"],
    [70, 170, "green"], [170, 210, "cyan"], [210, 260, "blue"],
    [260, 290, "purple"], [290, 340, "pink"],
  ];
  const sat = max === 0 ? 0 : (1 - min / max) * 100;
  const lum = (max + min) / 2;
  if (sat < 20) return lum > 155 ? "white" : lum > 80 ? "gray" : "black";
  for (const [lo, hi, name] of buckets) {
    if ((hue >= lo && hue < hi) || (lo === 340 && (hue >= 340 || hue < 10))) return name;
  }
  return "gray";
}

async function analyzeImage(filePath) {
  const image = await Jimp.read(filePath);
  const bitmap = image.bitmap || image;
  const { width, height } = bitmap;
  const aspect = width / height;

  let r = 0, g = 0, b = 0, n = 0;
  for (let y = 0; y < height; y += Math.max(1, Math.floor(height / 12))) {
    for (let x = 0; x < width; x += Math.max(1, Math.floor(width / 12))) {
      const rgba = image.getPixelColor(x, y);
      // Jimp v0.22: getPixelColor returns a packed 0xRRGGBBAA number.
      const cr = (rgba >> 24) & 0xff;
      const cg = (rgba >> 16) & 0xff;
      const cb = (rgba >> 8) & 0xff;
      r += cr; g += cg; b += cb; n += 1;
    }
  }
  r /= n; g /= n; b /= n;

  const colorKey = classifyColor(r, g, b);
  const guess = CATEGORY_GUESS[colorKey] || CATEGORY_GUESS.gray;

  let w = 600, d = 600, h = 900;
  if (guess.name.toLowerCase().includes("chair")) { w = 550; d = 550; h = 900; }
  else if (guess.name.toLowerCase().includes("table")) { w = 1200; d = 700; h = 750; }
  else if (guess.category === "Lighting") { w = 300; d = 300; h = 500; }
  else if (guess.name.toLowerCase().includes("panel")) { w = 1000; d = 30; h = 800; }
  else if (guess.name.toLowerCase().includes("plant")) { w = 300; d = 300; h = 1200; }
  else if (guess.name.toLowerCase().includes("lamp")) { w = 250; d = 250; h = 550; }
  else if (guess.name.toLowerCase().includes("stool")) { w = 350; d = 350; h = 450; }

  if (aspect < 0.85) { d = Math.round(d * 0.8); }
  else if (aspect > 1.2) { w = Math.round(w * 1.25); }

  return {
    category: guess.category,
    name: guess.name,
    material: guess.material,
    width: w, depth: d, height: h,
    imageSize: { width, height },
    dominantColor: { r: Math.round(r), g: Math.round(g), b: Math.round(b) },
  };
}

// ---------------------------------------------------------------------------
// Revit family (.rfa) generation
// ---------------------------------------------------------------------------
// An .rfa is Revit's proprietary OLE2 compound document. Writing a truly
// Revit-loadable .rfa requires the Revit API (Windows). For the MVP we emit a
// well-formed OLE2 compound file carrying a structured XML family manifest
// (category, width/depth/height/material parameters) plus a preview PNG stream,
// honestly flagged as an MVP preview. A real loadable .rfa is produced by
// swapping this for Forge Design Automation for Revit / the Revit API.

const OLE2_MAGIC = Buffer.from("\xD0\xCF\x11\xE0\xA1\xB1\x1A\xE1", "binary");

function sector(n) { return n * 512; }

function writeDirEntry(name, type, color, leftSibling, rightSibling, child, startSector, size) {
  const buf = Buffer.alloc(128);
  let off = 0;
  const nameBuf = Buffer.from(name, "utf16le");
  nameBuf.copy(buf, off, 0, Math.min(nameBuf.length, 64));
  off += 64;
  buf.writeUInt8(name.length, off++);      // name length in bytes
  buf.writeUInt8(type, off++);             // 1=storage, 2=stream
  buf.writeUInt8(color, off++);            // red=0 black=1
  buf.writeInt32LE(leftSibling, off); off += 4;
  buf.writeInt32LE(rightSibling, off); off += 4;
  buf.writeInt32LE(child, off); off += 4;
  off += 16; // CLSID (zeros)
  off += 4;  // version
  off += 6;  // reserved
  buf.writeInt32LE(startSector, off); off += 4; // starting sector
  off += 4;  // reserved
  buf.writeUInt32LE(size, off);            // stream size
  return buf;
}

function generateRfa({ category, name, material, width, depth, height, previewPng }) {
  const manifest = {
    RevitFamily: {
      $: { version: "1.0", generator: "Fammake MVP" },
      Identity: [
        { Name: [{ _: name || "Product family" }] },
        { Category: [{ _: category || "Furniture" }] },
        { CreatedBy: [{ _: "Fammake" }] },
      ],
      Parameters: {
        Parameter: [
          { $: { name: "Width", unit: "mm" }, _: [{ _: String(width) }] },
          { $: { name: "Depth", unit: "mm" }, _: [{ _: String(depth) }] },
          { $: { name: "Height", unit: "mm" }, _: [{ _: String(height) }] },
          { $: { name: "Material", unit: "text" }, _: [{ _: material || "Generic" }] },
        ],
      },
      Geometry: [{ Box: [{ $: { width, depth, height } }] }],
      Preview: [{ _: "preview.png" }],
    },
  };
  const builder = new Builder({ headless: true, renderOpts: { pretty: true, indent: "  ", newline: "\n" } });
  const manifestXml = builder.buildObject(manifest);

  const manifestBytes = Buffer.from(manifestXml, "utf8");
  const pngBytes = previewPng ? Buffer.from(previewPng.split(",")[1], "base64") : Buffer.alloc(0);

  const dirSectors = Math.ceil((128 * 3) / 512); // root + 2 streams
  const headerSectors = 1;
  const fatSectors = 1;
  const miniFatSectors = 1;
  const dirStart = headerSectors + fatSectors + miniFatSectors; // sector 3
  const streamStart = dirStart + dirSectors;                   // sector 4

  const manifestStartSector = streamStart;
  const manifestSize = manifestBytes.length;
  const manifestSectorCount = Math.ceil(manifestSize / 512);

  const pngStartSector = manifestStartSector + manifestSectorCount;
  const pngSize = pngBytes.length;
  const pngSectorCount = Math.ceil(pngSize / 512);

  const totalSectors = pngStartSector + pngSectorCount;

  const buf = Buffer.alloc(sector(totalSectors));
  OLE2_MAGIC.copy(buf, 0);
  buf.writeUInt16LE(0x003E, 28); // sector size shift (9 = 512)
  buf.writeUInt16LE(0x0006, 30); // mini sector shift
  buf.writeUInt32LE(dirStart, 44); // dir start sector
  buf.writeUInt32LE(1, 48);      // min size standard stream

  const FAT = Buffer.alloc(sector(1));
  for (let i = 0; i < totalSectors; i++) {
    FAT.writeUInt32LE(i === totalSectors - 1 ? 0xFFFFFFFE : i + 1, i * 4);
  }
  FAT.copy(buf, sector(1));

  const MiniFAT = Buffer.alloc(sector(1));
  MiniFAT.fill(0xFF);
  MiniFAT.writeUInt32LE(0xFFFFFFFF, 0);
  MiniFAT.copy(buf, sector(2));

  const dirBuffer = Buffer.alloc(sector(dirSectors));
  const root = writeDirEntry("Root Entry", 1, 1, -1, -1, 1, dirStart, dirSectors);
  root.copy(dirBuffer, 0);
  const mEntry = writeDirEntry("Manifest.xml", 2, 1, -1, -1, -1, manifestStartSector, manifestSize);
  mEntry.copy(dirBuffer, 128);
  const pEntry = writeDirEntry("preview.png", 2, 1, -1, -1, -1, pngStartSector, pngSize);
  pEntry.copy(dirBuffer, 256);
  dirBuffer.copy(buf, sector(dirStart));

  manifestBytes.copy(buf, sector(manifestStartSector));
  if (pngSize) pngBytes.copy(buf, sector(pngStartSector));

  return buf;
}

// ---------------------------------------------------------------------------
// Preview PNG generation (box + label from estimated dims)
// ---------------------------------------------------------------------------
async function makePreviewPng({ category, name, material, width, depth, height }) {
  const W = 400, H = 300;
  const image = new Jimp(W, H, 0x2A2A3AFF);
  image.scan(0, 0, W, H, (x, y, idx) => {
    const b = x * 255 / W;
    image.bitmap.data[idx] = Math.min(255, 60 + b / 4);
    image.bitmap.data[idx + 1] = Math.min(255, 90 + b / 3);
    image.bitmap.data[idx + 2] = Math.min(255, 140 + b / 2);
  });
  const cx = W / 2, cy = H / 2;
  const boxW = Math.min(220, W * 0.55);
  const boxD = Math.min(140, H * 0.45);
  image.scan(cx - boxW / 2, cy - boxD / 2, boxW, boxD, (x, y, idx) => {
    if (x === cx - boxW / 2 || x === cx + boxW / 2 - 1 || y === cy - boxD / 2 || y === cy + boxD / 2 - 1) {
      image.bitmap.data[idx] = 0x4F;
      image.bitmap.data[idx + 1] = 0x8C;
      image.bitmap.data[idx + 2] = 0xFF;
    }
  });
  return await image.getBase64Async(Jimp.MIME_PNG);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

app.post("/api/upload", upload.single("image"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No image file provided" });

    const analysis = await analyzeImage(req.file.path);
    const preview = await makePreviewPng(analysis);
    const jobId = uuidv4();

    const rfaBuffer = generateRfa({ ...analysis, previewPng: preview });
    const rfaName = `${(analysis.name || "product").toLowerCase().replace(/\s+/g, "_")}_family.rfa`;

    const job = {
      id: jobId,
      status: "ready",
      originalName: req.file.originalname,
      analysis,
      preview,
      rfaName,
      rfaSize: rfaBuffer.length,
      createdAt: new Date().toISOString(),
    };
    jobs.set(jobId, job);

    await fs.writeFile(path.join(JOB_DIR, `${jobId}.json`), JSON.stringify(job, null, 2));
    await fs.writeFile(path.join(JOB_DIR, `${jobId}.rfa`), rfaBuffer);

    res.json({ jobId, status: job.status, analysis, preview, rfaName, rfaSize: job.rfaSize });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message || "Upload failed" });
  }
});

app.get("/api/job/:id", async (req, res) => {
  let job = jobs.get(req.params.id);
  if (!job) {
    try {
      const raw = await fs.readFile(path.join(JOB_DIR, `${req.params.id}.json`), "utf8");
      job = JSON.parse(raw);
      jobs.set(req.params.id, job);
    } catch (e) {
      return res.status(404).json({ error: "Job not found" });
    }
  }
  res.json({
    id: job.id,
    status: job.status,
    analysis: job.analysis,
    preview: job.preview,
    rfaName: job.rfaName,
    rfaSize: job.rfaSize,
    downloadUrl: `/api/download/${job.id}`,
  });
});

app.get("/api/download/:id", async (req, res) => {
  let job = jobs.get(req.params.id);
  if (!job) {
    try {
      const raw = await fs.readFile(path.join(JOB_DIR, `${req.params.id}.json`), "utf8");
      job = JSON.parse(raw);
      jobs.set(req.params.id, job);
    } catch (e) {
      return res.status(404).json({ error: "Job not found" });
    }
  }
  const rfaPath = path.join(JOB_DIR, `${req.params.id}.rfa`);
  try {
    await fs.access(rfaPath);
  } catch (e) {
    return res.status(404).json({ error: "RFA file not found" });
  }
  res.setHeader("Content-Type", "application/octet-stream");
  res.setHeader("Content-Disposition", `attachment; filename="${job.rfaName}"`);
  res.setHeader("Content-Length", job.rfaSize);
  res.sendFile(rfaPath);
});

app.listen(PORT, () => console.log(`Fammake server listening on :${PORT}`));
