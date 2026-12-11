import type { MetadataRoute } from 'next';

export default function sitemap(): MetadataRoute.Sitemap {
  const origin = 'https://studio-brenno-mancini-spinning.vercel.app';
  return [{ url: `${origin}/` }, { url: `${origin}/regras` }, { url: `${origin}/privacidade` }];
}
