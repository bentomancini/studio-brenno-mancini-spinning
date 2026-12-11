import { ProtectedScreen } from '@/components/protected-screen';
import { StudentFile } from '@/components/student-file';
import { uuid } from '@/contracts';
import { notFound } from 'next/navigation';
export const metadata = { title: 'Ficha do aluno' };
export default async function Page({ params }: { params: Promise<{ id: string }> }) { const { id } = await params; if (!uuid.safeParse(id).success) notFound(); return <ProtectedScreen path={`/admin/alunos/${id}`} admin><StudentFile id={id} /></ProtectedScreen>; }
