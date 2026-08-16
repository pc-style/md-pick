import { cp, mkdir, readFile, rm } from "node:fs/promises";

const manifest = JSON.parse(await readFile("manifest.json", "utf8"));
const output = "dist/md-pick";
await rm("dist", { recursive: true, force: true });
await mkdir(output, { recursive: true });

for (const path of ["manifest.json", "background.js", "content.js", "options"]) {
  await cp(path, `${output}/${path}`, { recursive: true });
}

console.log(`Built ${manifest.name} ${manifest.version} in ${output}`);
