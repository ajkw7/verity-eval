import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcHtml = path.join(rootDir, "src", "ui", "index.html");
const destDir = path.join(rootDir, "dist", "ui");
const destHtml = path.join(destDir, "index.html");

fs.mkdirSync(destDir, { recursive: true });
fs.copyFileSync(srcHtml, destHtml);
