import { ProtectedScreen } from '@/components/protected-screen';
import { AdminReports } from '@/components/reports';
export const metadata = { title: 'Relatórios' };
export default function Page() { return <ProtectedScreen path="/admin/relatorios" admin finance><AdminReports /></ProtectedScreen>; }
