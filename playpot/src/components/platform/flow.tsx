/** The money path of the Kingdom, drawn once: nodes are panels, edges hairlines, the live path lime, paths that wait for a decision dashed. It never carries numbers. */

export type FlowDapp = Readonly<{ name: string; sub: string; live: boolean }>;

export function FlowDiagram({ dapps, policyFrozen, polLive }: { dapps: readonly FlowDapp[]; policyFrozen: boolean; polLive: boolean }) {
  const rows = dapps.slice(0, 3);
  const ys = rows.length === 1 ? [124] : rows.length === 2 ? [70, 178] : [34, 124, 214];
  const live = (flag: boolean) => (flag ? 'edge live' : 'edge dim');
  const budgets: readonly [string, number, boolean][] = [['Retained', 20, false], ['Buyback', 76, false], ['PoL · B_app', 132, polLive], ['Growth', 188, false], ['Partners', 244, false]];
  return <svg className="viz flow" viewBox="0 0 1200 300" role="img" aria-label="From dApp revenue through the treasury and the budgets to reward roots and wallets">
    <defs><marker id="flow-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0,1 L9,5 L0,9 Z" className="arrow live" /></marker></defs>
    {rows.map((dapp, index) => {
      const y = ys[index] + 26;
      const d = y === 150 ? `M220,150 H304` : `M220,${y} C265,${y} 265,150 310,150`;
      return <path key={dapp.name} className={live(dapp.live)} d={d} markerEnd={dapp.live ? 'url(#flow-arrow)' : undefined} />;
    })}
    <path className="edge live" d="M490,150 H560" markerEnd="url(#flow-arrow)" />
    {budgets.map(([name, y, isLive]) => { const cy = y + 17; const d = cy === 150 ? 'M740,150 H800' : `M740,150 C770,150 770,${cy} 800,${cy}`; return <path key={name} className={live(isLive && policyFrozen === false ? true : isLive)} d={d} markerEnd={isLive ? 'url(#flow-arrow)' : undefined} />; })}
    <path className={live(polLive)} d="M950,149 C985,149 985,122 1020,122" markerEnd={polLive ? 'url(#flow-arrow)' : undefined} />
    <path className={live(polLive)} d="M1100,148 V190" markerEnd={polLive ? 'url(#flow-arrow)' : undefined} />
    <text className="edge-label" x="525" y="192" textAnchor="middle">SWEEP · DAILY</text>
    <text className="edge-label" x="770" y="292" textAnchor="middle">{policyFrozen ? 'F_AVAILABLE SPLIT BY THE PUBLISHED POLICY' : 'F_AVAILABLE SPLIT BY POLICY · POLICY NOT FROZEN'}</text>
    <text className="edge-label" x="985" y="180" textAnchor="middle">E_APP · ONE ROOT PER EPOCH</text>
    <text className="edge-label" x="1108" y="174">CLAIM BY LEAF</text>
    {rows.map((dapp, index) => <g key={dapp.name}><rect className={`node${dapp.live ? ' live' : ' dim'}`} x="30" y={ys[index]} width="190" height="52" rx="6" /><text className="node-title" x="44" y={ys[index] + 22}>{dapp.name}</text><text className="node-sub" x="44" y={ys[index] + 40}>{dapp.sub}</text></g>)}
    <g><rect className="node live" x="310" y="124" width="180" height="52" rx="6" /><text className="node-title" x="324" y="146">Receivers</text><text className="node-sub" x="324" y="164">One per dApp · address</text></g>
    <g><rect className="node live" x="560" y="124" width="180" height="52" rx="6" /><text className="node-title" x="574" y="146">Treasury vault</text><text className="node-sub" x="574" y="164">C per epoch</text></g>
    {budgets.map(([name, y, isLive]) => <g key={name}><rect className={`node${isLive ? ' live' : ' dim'}`} x="800" y={y} width="150" height="34" rx="6" /><text className="node-title" x="814" y={y + 22}>{name}</text></g>)}
    <g><rect className={`node${polLive ? ' live' : ' dim'}`} x="1020" y="96" width="160" height="52" rx="6" /><text className="node-title" x="1034" y="118">Reward roots</text><text className="node-sub" x="1034" y="136">Challenge · multisig</text></g>
    <g><rect className={`node${polLive ? ' live' : ' dim'}`} x="1020" y="190" width="160" height="52" rx="6" /><text className="node-title" x="1034" y="212">Wallets</text><text className="node-sub" x="1034" y="230">Leaf by leaf</text></g>
  </svg>;
}
