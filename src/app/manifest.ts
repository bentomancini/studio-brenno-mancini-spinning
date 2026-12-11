import type { MetadataRoute } from 'next';

export const dynamic = 'force-static';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'Studio Brenno Mancini Spinning',
    short_name: 'Studio Mancini',
    description: 'Consulte a agenda e gerencie suas reservas no Studio Brenno Mancini.',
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
      { name: 'Agenda de aulas', short_name: 'Agenda', url: '/aluno/agenda', icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }] },
      { name: 'Minhas reservas', short_name: 'Reservas', url: '/aluno/reservas', icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }] },
    ],
    icons: [
      {
        src: '/icon-192.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/icon-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        // Same mark with a safety margin, for launchers that crop icons into shapes.
        src: '/icon-maskable-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
      {
        src: '/apple-touch-icon.png',
        sizes: '180x180',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/icon.svg',
        sizes: 'any',
        type: 'image/svg+xml',
        purpose: 'any',
      },
    ],
  };
}
