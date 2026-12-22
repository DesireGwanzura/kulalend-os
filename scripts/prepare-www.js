const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const www = path.join(root, 'www');

fs.rmSync(www, { recursive: true, force: true });
fs.mkdirSync(www, { recursive: true });

const files = ['index.html', 'cloud-engine.js', 'config.js', 'manifest.json', 'sw.js', 'icon.svg', 'offline.html'];
for (const file of files) {
  const src = path.join(root, file);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(www, file));
  }
}

const iconsSrc = path.join(root, 'icons');
const iconsDst = path.join(www, 'icons');
if (fs.existsSync(iconsSrc)) {
  fs.mkdirSync(iconsDst, { recursive: true });
  for (const f of ['icon-192.png', 'icon-512.png']) {
    if (fs.existsSync(path.join(iconsSrc, f))) {
      fs.copyFileSync(path.join(iconsSrc, f), path.join(iconsDst, f));
    }
  }
}

console.log('Prepared www/ bundle for Capacitor Android build.');
