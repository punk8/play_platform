import type { Metadata } from 'next';
import LocalPurchaseView from '@/components/local-purchase/purchase-view';
export const metadata:Metadata={title:'Local simulated purchase',description:'Local, individually confirmed simulated purchases and record recovery for authorized test accounts.',robots:{index:false,follow:false}};
export default function Page(){return <LocalPurchaseView/>;}
