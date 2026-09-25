import PlaypotSite from '@/components/playpot/site';
export default async function Page({params}:{params:Promise<{round:string}>}){const {round}=await params;return <PlaypotSite page="result" roundId={Number(round)} />;}
