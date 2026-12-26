import type { ReactNode } from 'react';
import type { Metadata, Viewport } from 'next';
import localFont from 'next/font/local';
import './globals.css';
import { ServiceWorker } from '@/components/service-worker';

// Preloaded, with a fallback of the same width: the text does not reflow when the fonts arrive.
// Same self-hosted @fontsource files as before; the CSS uses the two variables.
const sourceSans = localFont({
  src: [
    { path: '../../node_modules/@fontsource/source-sans-3/files/source-sans-3-latin-400-normal.woff2', weight: '400', style: 'normal' },
    { path: '../../node_modules/@fontsource/source-sans-3/files/source-sans-3-latin-600-normal.woff2', weight: '600', style: 'normal' },
    { path: '../../node_modules/@fontsource/source-sans-3/files/source-sans-3-latin-700-normal.woff2', weight: '700', style: 'normal' },
  ],
  variable: '--font-body',
});
const barlowCondensed = localFont({
  src: '../../node_modules/@fontsource/barlow-condensed/files/barlow-condensed-latin-700-normal.woff2',
  weight: '700', style: 'normal', variable: '--font-display',
});

export const metadata: Metadata = {
  title: { default: 'Studio Brenno Mancini Spinning', template: '%s | Studio Brenno Mancini' },
  description: 'Consulte a agenda e gerencie suas reservas de spinning no Studio Brenno Mancini.',
  robots: { index: false, follow: false },
  verification: { google: ['QZQE1NBuZd0-tgmrA_CxNZ0qHkhmH-lShpg41MZqg-k', 'dVia4LCzlHoHvA1iH9TR6Oa6Sx73fLrWVsf51Zgd0H8'] },
  icons: {
    icon: [
      { url: '/icon-192.png', sizes: '192x192', type: 'image/png' },
    ],
    apple: [
      { url: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' },
    ],
    shortcut: '/icon-192.png',
  },
  manifest: '/manifest.webmanifest',
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
    title: 'Studio Mancini',
  },
};
export const viewport: Viewport = { width: 'device-width', initialScale: 1, viewportFit: 'cover', themeColor: '#141715', colorScheme: 'dark' };
export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="pt-BR" data-theme="dark" className={`${sourceSans.variable} ${barlowCondensed.variable}`}><body><a className="skip-link" href="#conteudo">Pular para o conteúdo</a>{children}<ServiceWorker /></body></html>;
}
