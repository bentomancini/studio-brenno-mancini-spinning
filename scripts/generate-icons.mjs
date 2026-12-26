// Gera os PNGs da marca a partir dos vetores:
//   node scripts/generate-icons.mjs
// public/icon.svg  (só o símbolo)      -> ícones do celular, da aba do navegador e das notificações
// public/logo.svg  (logo completa)     -> public/logo-email.png (e-mail não aceita SVG)
// sharp vem junto com o Next.
import { copyFile, readFile } from 'node:fs/promises';
import sharp from 'sharp';

const BACKGROUND = '#000000';
const icon = await readFile('public/icon.svg', 'utf8');
const path = /<path[^>]*>/.exec(icon)?.[0];
if (!path) throw new Error('public/icon.svg sem o desenho do símbolo.');

// Símbolo no desenho original: 596 x 484, centro em (766, 301).
// `width` é a parte da largura do ícone que o símbolo ocupa.
async function render(size, width, file) {
  const scale = 1000 * width / 596;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" width="${size}" height="${size}"><rect width="1000" height="1000" fill="${BACKGROUND}"/><g transform="translate(500 500) scale(${scale}) translate(-766 -301)">${path}</g></svg>`;
  await sharp(Buffer.from(svg)).removeAlpha().png({ compressionLevel: 9 }).toFile(file);
  console.log(file);
}

// Cantos retos: iPhone e Android arredondam sozinhos.
await render(180, 0.8, 'public/apple-touch-icon.png');
await render(180, 0.8, 'public/apple-touch-icon-precomposed.png');
await render(192, 0.84, 'public/icon-192.png');
await render(512, 0.84, 'public/icon-512.png');
// Margem extra: o Android pode recortar este em círculo.
await render(512, 0.64, 'public/icon-maskable-512.png');

await sharp('public/logo.svg', { density: 144 }).resize({ width: 480 }).png({ compressionLevel: 9 }).toFile('public/logo-email.png');
console.log('public/logo-email.png');
await copyFile('public/icon.svg', 'src/app/icon.svg');
