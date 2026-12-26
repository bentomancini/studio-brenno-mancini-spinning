import type { MetadataRoute } from 'next';

export const dynamic = 'force-static';

// ?v=N: raise it (here, layout.tsx, favicon.ico and sw.js) when the icon art changes, so phones
// and browsers do not keep showing the copy they saved.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'Sprint Club Holambra',
    short_name: 'Sprint Club',
    description: 'Consulte a agenda e gerencie suas reservas no Sprint Club Holambra.',
    id: '/',
    // Opened from the home screen, the app goes straight to the student area;
    // unauthenticated visitors are redirected to login by the server.
    start_url: '/aluno',
    scope: '/',
    lang: 'pt-BR',
    dir: 'ltr',
    display: 'standalone',
    display_override: ['standalone', 'minimal-ui'],
    orientation: 'portrait',
    background_color: '#141715',
    theme_color: '#141715',
    categories: ['health', 'fitness', 'sports', 'lifestyle'],
    shortcuts: [
      { name: 'Agenda de aulas', short_name: 'Agenda', url: '/aluno/agenda', icons: [{ src: '/icon-192.png?v=2', sizes: '192x192', type: 'image/png' }] },
      { name: 'Minhas reservas', short_name: 'Reservas', url: '/aluno/reservas', icons: [{ src: '/icon-192.png?v=2', sizes: '192x192', type: 'image/png' }] },
    ],
    icons: [
      {
        src: '/icon-192.png?v=2',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/icon-512.png?v=2',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        // Same mark with a safety margin, for launchers that crop icons into shapes.
        src: '/icon-maskable-512.png?v=2',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
      {
        src: '/apple-touch-icon.png?v=2',
        sizes: '180x180',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/icon.svg?v=2',
        sizes: 'any',
        type: 'image/svg+xml',
        purpose: 'any',
      },
    ],
  };
}
