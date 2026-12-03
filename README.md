# Camvis — Real-Time Live Rundown Monitor

Aplikasi web monitoring rundown event real-time multi-ruangan, manajemen jadwal PIC, dan arsip riwayat event berbasis Firebase Realtime Database & GitHub Pages.

## Rebuild Tailwind CSS

Styling produksi menggunakan file prebuilt [`css/tailwind.css`](./css/tailwind.css) (bukan Tailwind Play CDN). Setelah menambah atau mengubah utility class Tailwind di `index.html` atau `js/**/*.js`, jalankan:

```bash
npm run build:css
```

Atau langsung via `npx`:

```bash
npx tailwindcss@3 -i ./src/input.css -o ./css/tailwind.css --minify
```

## Firebase Rules

Referensi aturan keamanan dan validasi Realtime Database tersedia di [`database.rules.json`](./database.rules.json) untuk disalin ke Firebase Console → Realtime Database → Rules.

