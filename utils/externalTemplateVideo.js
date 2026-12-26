/*
  VIDEO TEMPLATE: bg video + text overlay PNG -> final MP4 (ffmpeg, background mein)

  Rakhna:   backend/services/externalTemplateVideo.js   (models/, routes/, utils/ ke saath wala folder)
  Install:  npm i ffmpeg-static

  - Template ki bg video server par hi hai: uploads/templates/<bgVideoName>
    (photo routes wali file isi folder mein save karti hai), to download ki zaroorat nahi.
  - Final MP4 S3 par jaati hai: event-invites/<userId>/<eventId>/...  (image wale folder mein hi)
  - Ek time par sirf MAX_PARALLEL video banti hain, taaki server ka CPU full na ho.
*/

const { spawn } = require("child_process");
const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");
const ffmpegStatic = require("ffmpeg-static");

const EventInvite = require("../models/event-invite");
const TemplateMaster = require("../models/uploadEventTemplate");
const { s3, S3_BUCKET } = require("../utils/awsConfigs");

const FFMPEG = process.env.FFMPEG_PATH || ffmpegStatic || "ffmpeg";
const TEMPLATE_VIDEO_DIR = path.join(__dirname, "../uploads/templates");
const MAX_PARALLEL = 2;
// frontend bhi isi URL se bg video leta hai
const TEMPLATE_ASSET_URL =
  process.env.TEMPLATE_ASSET_URL || "https://horaservices.com/api/template-assets/templates";

const even = (n) => Math.max(2, Math.round(Number(n) / 2) * 2);

/* ---------- chhota queue: ek saath bahut saari ffmpeg na chalen ---------- */
let running = 0;
const waiting = [];
const runNext = () => {
  if (running >= MAX_PARALLEL || !waiting.length) return;
  const { job, resolve, reject } = waiting.shift();
  running++;
  job()
    .then(resolve, reject)
    .finally(() => {
      running--;
      runNext();
    });
};
const enqueue = (job) =>
  new Promise((resolve, reject) => {
    waiting.push({ job, resolve, reject });
    runNext();
  });

/* ---------- ffmpeg ---------- */
const runFfmpeg = (args) =>
  new Promise((resolve, reject) => {
    const proc = spawn(FFMPEG, args);
    let log = "";
    proc.stderr.on("data", (d) => {
      log = (log + d.toString()).slice(-4000);
    });
    proc.on("error", reject);
    proc.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}\n${log}`)),
    );
  });

const getBgVideo = async (bgVideoName, dir) => {
  const name = path.basename(bgVideoName);
  const localPath = path.join(TEMPLATE_VIDEO_DIR, name);
  if (fs.existsSync(localPath)) {
    console.log(`[video] bg video local se: ${localPath}`);
    return localPath;
  }

  const url = `${TEMPLATE_ASSET_URL}/${encodeURIComponent(name)}`;
  const res = await fetch(url); // Node 18+
  if (!res.ok || !res.body) throw new Error(`Bg video download fail (${res.status}): ${url}`);

  const tempPath = path.join(dir, "bg.mp4");
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tempPath));
  console.log(`[video] bg video download hui: ${url}`);
  return tempPath;
};

/* ---------- video text timing ---------- */
// Frontend ek hi "overlay" file mein kai PNG jod kar bhejta hai. Unhe alag karo.
const splitPngs = (buffer) => {
  const parts = [];
  let start = 0;
  while (start + 8 < buffer.length) {
    let pos = start + 8; // PNG signature
    let type = "";
    while (type !== "IEND" && pos + 8 <= buffer.length) {
      const length = buffer.readUInt32BE(pos);
      type = buffer.toString("ascii", pos + 4, pos + 8);
      pos += 12 + length;
    }
    parts.push(buffer.subarray(start, pos));
    start = pos;
  }
  return parts;
};

// Frontend ke readTimings jaisa hi (order same hona zaroori hai)
const readTimings = (css = "") => {
  const map = new Map();
  for (const m of css.matchAll(/--show-at:\s*([\d.]+);\s*--hide-at:\s*([\d.]+)/g)) {
    const show = Number(m[1]) || 0;
    const hide = Number(m[2]) || 0;
    if (show || hide) map.set(`${show}_${hide}`, { show, hide });
  }
  return [...map.values()].sort((a, b) => a.show - b.show || a.hide - b.hide);
};

// bg video ko overlay ke size par laao, upar transparent PNG lagao
// overlayPaths[0] hamesha dikhta hai, overlayPaths[i] sirf timings[i - 1] ke time par
const composeMp4 = async ({ inputPath, overlayPaths, timings, outPath, width, height }) => {
  const w = even(Math.min(1920, width || 1080));
  const h = even(Math.min(3414, height || 1920));

  await runFfmpeg([
    "-y",
    "-i", inputPath,
    ...overlayPaths.flatMap((p) => ["-i", p]),
    "-filter_complex",
    // bg video ko overlay ke size par (bicubic/lanczos), overlay already isi size ki hai
    `[0:v]scale=${w}:${h}:flags=lanczos+accurate_rnd+full_chroma_int,setsar=1[bg];` +
      `[bg][1:v]overlay=0:0:format=auto[v0];` +
      timings
        .map(({ show, hide }, i) => {
          const when = hide ? `gte(t,${show})*lt(t,${hide})` : `gte(t,${show})`;
          return `[v${i}][${i + 2}:v]overlay=0:0:format=auto:enable='${when}'[v${i + 1}];`;
        })
        .join("") +
      `[v${timings.length}]format=yuv420p[v]`,
    "-map", "[v]",
    "-map", "0:a?", // audio ho to rakho
    "-c:v", "libx264",
    "-preset", "medium", // veryfast se behtar compression (thoda slow, ~2x)
    "-crf", "16", // quality: 18 = bahut achhi, 16 = near-lossless. Kam number = better, file badi
    "-profile:v", "high",
    "-level", "4.2",
    "-threads", "2",
    "-colorspace", "bt709",
    "-color_primaries", "bt709",
    "-color_trc", "bt709",
    "-c:a", "aac",
    "-b:a", "192k",
    "-movflags", "+faststart", // WhatsApp / browser mein turant chale
    "-shortest",
    outPath,
  ]);
};

/*
  Route isko call karta hai (await NAHI). Route pehle hi DB mein
  externalTemplateVideoStatus = "processing" aur externalTemplateVideoJobId = jobId save kar chuka hota hai.
*/
const startVideoCompose = ({ eventId, userId, templateId, jobId, overlayBuffer, width, height }) => {
  enqueue(async () => {
    const t0 = Date.now();
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "invite-video-"));
    let uploadedKey = null;

    try {
      // 1. Template ki bg video (local file ya S3 wala URL)
      const template = await TemplateMaster.findById(templateId)
        .select("configs.bgVideoName configs.cssCode")
        .lean();
      const bgVideoName = template?.configs?.bgVideoName;
      if (!bgVideoName) throw new Error("Template mein bgVideoName nahi hai");

      const inputPath = await getBgVideo(bgVideoName, dir);

      // 2. Overlay + ffmpeg
      const outPath = path.join(dir, "out.mp4");
      const images = splitPngs(overlayBuffer);
      // 1 PNG = bina timing wala template (ya purana frontend): sab kuch hamesha dikhega
      const timings = images.length > 1 ? readTimings(template.configs.cssCode) : [];
      if (images.length !== timings.length + 1) {
        throw new Error(`Overlay ${images.length} mile, timings ${timings.length}: match nahi hue`);
      }
      const overlayPaths = images.map((_, i) => path.join(dir, `overlay_${i}.png`));
      await Promise.all(images.map((image, i) => fsp.writeFile(overlayPaths[i], image)));
      await composeMp4({ inputPath, overlayPaths, timings, outPath, width, height });

      // 3. S3 upload
      const upload = await s3
        .upload({
          Bucket: S3_BUCKET,
          Key: `event-invites/${userId}/${eventId}/external-template-video-${Date.now()}.mp4`,
          Body: fs.createReadStream(outPath),
          ContentType: "video/mp4",
        })
        .promise();
      uploadedKey = upload.Key;

      // 4. DB update, sirf agar ye hi latest job hai (user ne beech mein dobara submit na kiya ho)
      const updated = await EventInvite.findOneAndUpdate(
        { _id: eventId, externalTemplateVideoJobId: jobId },
        {
          $set: {
            externalTemplateVideoUrl: upload.Location,
            externalTemplateVideoKey: upload.Key,
            externalTemplateVideoStatus: "ready",
          },
        },
        { new: true },
      );

      if (!updated) {
        // purana job tha, naya aa chuka: ye video kaam ki nahi
        await s3.deleteObject({ Bucket: S3_BUCKET, Key: uploadedKey }).promise().catch(() => {});
        console.log(`[video] ${eventId} purana job (${jobId}) skip`);
        return;
      }

      console.log(`[video] ${eventId} ready ${Date.now() - t0}ms mein`);
    } catch (err) {
      console.error(`[video] ${eventId} failed:`, err.message);
      await EventInvite.updateOne(
        { _id: eventId, externalTemplateVideoJobId: jobId },
        { $set: { externalTemplateVideoStatus: "failed" } },
      ).catch(() => {});
    } finally {
      fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }).catch((err) => console.error("[video] queue error:", err));
};

module.exports = { startVideoCompose };