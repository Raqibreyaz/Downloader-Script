#!/usr/bin/env node
const { spawn } = require("child_process");
const cliProgress = require("cli-progress");
const path = require("path");
const fs = require("fs");

// 📄 Load config.json
const CONFIG_PATH = path.resolve(__dirname, "config.json");
let userConfig = {};
try {
  userConfig = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"));
} catch (err) {
  console.error("⚠️  Could not read config.json — using defaults.\n", err.message);
}

// 🎬 Map simple quality values → yt-dlp format selectors
const QUALITY_MAP = {
  "360":  "bv*[height<=360]+ba/b",
  "480":  "bv*[height<=480]+ba/b",
  "720":  "bv*[height<=720]+ba/b",
  "1080": "bv*[height<=1080]+ba/b",
  "1440": "bv*[height<=1440]+ba/b",
  "2160": "bv*[height<=2160]+ba/b",
  "best": "bv*+ba/b",
};

// 🧩 Config (reads from config.json, falls back to defaults)
const CONFIG = {
  QUALITY:              QUALITY_MAP[String(userConfig.quality)] || QUALITY_MAP["1080"],
  OUTPUT_DIR:           path.resolve(userConfig.outputDir || "./downloads"),
  CONCURRENT_DOWNLOADS: userConfig.concurrentDownloads || 3,
  RETRIES:              userConfig.retries || 2,
  COOKIES_FROM:         userConfig.cookiesFrom || null,
};

// Ensure output directory exists
fs.mkdirSync(CONFIG.OUTPUT_DIR, { recursive: true });

// 🛠️ Process CLI overrides (URLs passed as args still work)
const rawArgs = process.argv.slice(2);
const flags = rawArgs.filter(arg => arg.startsWith("-"));
const cliUrls = rawArgs.filter(arg => !arg.startsWith("-"));

const IS_AUDIO_ONLY = flags.includes("--audio") || flags.includes("-a") || userConfig.audioOnly === true;

// 🧱 Build task list
let tasks = [];
let taskId = 0;

// 1️⃣  CLI URLs take highest priority
if (cliUrls.length > 0) {
  tasks = cliUrls.map(url => ({ id: ++taskId, url, isPlaylist: false, isAudio: IS_AUDIO_ONLY }));
}
// 2️⃣  Individual URLs from config.json
else {
  const configUrls = userConfig.urls || [];
  configUrls.forEach(url => {
    tasks.push({ id: ++taskId, url, isPlaylist: false, isAudio: IS_AUDIO_ONLY });
  });

  // 3️⃣  Playlists from config.json
  const playlists = userConfig.playlists || [];
  playlists.forEach(pl => {
    const start = pl.start || 1;
    const end = pl.end || start;
    for (let i = start; i <= end; i++) {
      tasks.push({ id: ++taskId, url: pl.url, index: i, isPlaylist: true, isAudio: IS_AUDIO_ONLY });
    }
  });
}


if (tasks.length === 0) {
  console.log("⚠️ No videos to download.");
  process.exit(0);
}

console.log(`\n📂 Output Directory: ${CONFIG.OUTPUT_DIR}`);
console.log(`🚀 Starting ${tasks.length} ${IS_AUDIO_ONLY ? "audio" : "video"} task(s)...\n`);

// 🧭 Progress bar setup
const bar = new cliProgress.SingleBar(
  { format: "Overall progress |{bar}| {value}/{total} " + (IS_AUDIO_ONLY ? "Audios" : "Videos") + " • ETA: {eta_formatted}" },
  cliProgress.Presets.shades_classic
);
bar.start(tasks.length, 0);

let completed = 0;
let active = 0;
const queue = [...tasks];
const results = [];

async function getMetadata(task) {
  return new Promise((resolve) => {
    const args = [
      "--print", "%(title)s | %(duration_string)s", 
      "--no-playlist",
      "--js-runtimes", `node:${process.execPath}`,
      "--remote-components", "ejs:github"
    ];
    if (CONFIG.COOKIES_FROM) args.push("--cookies-from-browser", CONFIG.COOKIES_FROM);
    if (task.isPlaylist && task.index) args.push("--playlist-items", task.index.toString());
    args.push(task.url);

    const child = spawn("yt-dlp", args);
    let output = "";
    child.stdout.on("data", (data) => (output += data.toString()));
    child.on("close", () => {
      const parts = output.trim().split(" | ");
      resolve({
         title: parts[0] || "Unknown Title",
         duration: parts[1] || "??:??"
      });
    });
  });
}

async function downloadVideo(task, attempt = 1) {
  // Fetch metadata first for UX
  const meta = await getMetadata(task);
  task.title = meta.title;
  
  // Custom log above progress bar
  bar.stop();
  const actionEmoji = task.isAudio ? "🎵" : "📥";
  console.log(`\n[${completed + 1}/${tasks.length}] ${actionEmoji} ${meta.title} (${meta.duration})`);
  bar.start(tasks.length, completed);

  return new Promise((resolve) => {
    const extension = task.isAudio ? "mp3" : "mp4";
    const outputTemplate = task.isPlaylist
      ? path.join(CONFIG.OUTPUT_DIR, `${task.index} - %(title).80s.${extension}`)
      : path.join(CONFIG.OUTPUT_DIR, `%(title).80s.${extension}`);

    let cmdArgs = [
      "--no-abort-on-error",
      "--js-runtimes", `node:${process.execPath}`,
      "--remote-components", "ejs:github",
      "-o", outputTemplate,
    ];

    if (CONFIG.COOKIES_FROM) cmdArgs.push("--cookies-from-browser", CONFIG.COOKIES_FROM);

    if (task.isAudio) {
      cmdArgs.push("-f", "ba", "-x", "--audio-format", "mp3");
    } else {
      cmdArgs.push("-f", CONFIG.QUALITY, "--merge-output-format", "mp4");
    }

    cmdArgs.push("--embed-metadata", "--embed-thumbnail", "--concurrent-fragments", "5");

    if (task.isPlaylist && task.index) {
      cmdArgs.push("--playlist-items", task.index.toString());
    } else {
      cmdArgs.push("--no-playlist");
    }

    cmdArgs.push(task.url);

    const child = spawn("yt-dlp", cmdArgs);
    let stderr = "";

    child.stderr.on("data", (data) => { stderr += data.toString(); });

    child.on("close", (code) => {
      if (code === 0) {
        resolve({ success: true });
      } else if (attempt < CONFIG.RETRIES) {
        resolve(downloadVideo(task, attempt + 1));
      } else {
        resolve({ success: false, error: stderr.split("\n")[0] || "Unknown error" });
      }
    });
  });
}

async function processQueue() {
  if (queue.length === 0 && active === 0) {
    bar.stop();
    printSummary();
    return;
  }

  while (active < CONFIG.CONCURRENT_DOWNLOADS && queue.length > 0) {
    const task = queue.shift();
    active++;

    downloadVideo(task)
      .then((res) => {
        results.push({ task, ...res });
      })
      .finally(() => {
        active--;
        completed++;
        bar.update(completed);
        processQueue();
      });
  }
}

function printSummary() {
  console.log("\n" + "=".repeat(50));
  console.log("📊 DOWNLOAD SUMMARY");
  console.log("=".repeat(50));
  results.forEach((res) => {
    const status = res.success ? "✅ SUCCESS" : "❌ FAILED ";
    const info = res.success ? "" : ` (${res.error})`;
    console.log(`${status} | ${res.task.title}${info}`);
  });
  console.log("=".repeat(50));
  console.log(`✅ Finished: ${results.filter(r => r.success).length} successful, ${results.filter(r => !r.success).length} failed.\n`);
}

// 🚀 Start processing
processQueue();
