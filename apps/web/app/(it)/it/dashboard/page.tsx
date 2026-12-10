import type { Metadata } from 'next';
import DashboardHome from '../../../_components/DashboardHome';
import { loadOwnerData } from '../../../_components/owner';
export const metadata: Metadata = { title: 'Dashboard', description: 'Gestisci Sentinel e i logger dei tuoi server Discord.', robots: { index: false, follow: true } };
export default async function Page() { return <DashboardHome locale="it" owner={await loadOwnerData()} />; }
