import type { Metadata } from 'next';
import { PrivacyContent, PublicPage } from '@/components/public-site';

export const metadata: Metadata = {
  title: 'Política de Privacidade',
  description: 'Como o Studio Brenno Mancini cuida dos seus dados (LGPD).',
  alternates: { canonical: 'https://studio-brenno-mancini-spinning.vercel.app/privacidade' },
  robots: { index: true, follow: true },
};

export default function Page() {
  return <PublicPage title="Política de Privacidade" description="Quais dados usamos, para quê e como você pode pedir acesso, correção ou exclusão."><PrivacyContent /></PublicPage>;
}
