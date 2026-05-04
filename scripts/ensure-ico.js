/**
 * Builds build/icon.ico from icon.png so NSIS (Windows installer) accepts the icon.
 * Center-crops to a square if needed (png-to-ico requires square input).
 */

const fs = require('fs');
const path = require('path');
const { PNG } = require('pngjs');
const pngToIco = require('png-to-ico');

function centerCropSquare(png) {
  const side = Math.min(png.width, png.height);
  const ox = Math.floor((png.width - side) / 2);
  const oy = Math.floor((png.height - side) / 2);
  const out = new PNG({ width: side, height: side });

  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const si = ((y + oy) * png.width + (x + ox)) << 2;
      const di = (y * side + x) << 2;
      out.data[di] = png.data[si];
      out.data[di + 1] = png.data[si + 1];
      out.data[di + 2] = png.data[si + 2];
      out.data[di + 3] = png.data[si + 3];
    }
  }
  return out;
}

async function main() {
  const root = path.join(__dirname, '..');
  const pngPath = path.join(root, 'icon.png');
  const outDir = path.join(root, 'build');
  const squarePath = path.join(outDir, 'icon-square.png');
  const icoPath = path.join(outDir, 'icon.ico');

  if (!fs.existsSync(pngPath)) {
    console.warn('ensure-ico: icon.png missing; skipping ICO generation.');
    process.exit(0);
  }

  fs.mkdirSync(outDir, { recursive: true });

  const input = fs.readFileSync(pngPath);
  const png = PNG.sync.read(input);
  const square = png.width === png.height ? png : centerCropSquare(png);
  fs.writeFileSync(squarePath, PNG.sync.write(square));

  const ico = await pngToIco(squarePath);
  fs.writeFileSync(icoPath, ico);
  console.log('Wrote', icoPath);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
