import Link from 'next/link';
import type { ReactNode } from 'react';
import { Meter } from './charts';
import { Icon, type IconName } from './icons';

/** Server-rendered building blocks of the ledger pages, in the Vault system. */

/**
 * The page header as a working row: the page name, at most one muted line of definition, and the page's facts
 * (a reading stamp, a stage, the epoch clock) on the right. No statement, no repeat of the top bar.
 */
export function PageHead({ title, line, facts }: { title: string; line?: string; facts?: ReactNode }) {
  return <header className="page-head"><div className="t"><h1>{title}</h1>{line && <p>{line}</p>}</div>{facts && <div className="facts">{facts}</div>}</header>;
}

/** One fact in the page header: a dot for state, mono text. */
export function Fact({ dot, children }: { dot?: 'live' | 'off' | 'done' | 'error'; children: ReactNode }) {
  return <span className="fact">{dot && <span className={`dot ${dot}`} />}{children}</span>;
}

export function Panel({ index, icon, title, more, right, pad = true, children }: { index?: string; icon?: IconName; title: ReactNode; more?: Readonly<{ href: string; label: string }>; right?: ReactNode; pad?: boolean; children: ReactNode }) {
  return <section className="panel">
    <div className="ph"><h2>{index && <span className="n">{index}</span>}{icon && <Icon name={icon} size={16} />}<span>{title}</span></h2>{right ?? (more && <Link className="more" href={more.href}>{more.label}<Icon name="arrow" size={14} /></Link>)}</div>
    {pad ? <div className="pb">{children}</div> : children}
  </section>;
}

export type Stat = Readonly<{ label: string; value: string; unit?: string; note?: string; meter?: Readonly<{ fraction: number; second?: number }>; extra?: ReactNode }>;

export function StatGrid({ items, columns = 4 }: { items: readonly Stat[]; columns?: 2 | 3 | 4 }) {
  return <div className={`row c${columns}`} style={{ marginTop: 0 }}>{items.map(item => <div className="stat" key={item.label}><div className="lbl">{item.label}</div><div className="v">{item.value}{item.unit && <small>{item.unit}</small>}</div>{item.note && <div className="n">{item.note}</div>}{item.meter && <Meter fraction={item.meter.fraction} second={item.meter.second} />}{item.extra}</div>)}</div>;
}

export type Column = Readonly<{ key: string; label: string; numeric?: boolean; wrap?: boolean; mono?: boolean; width?: number }>;

export function Table({ columns, rows, empty, caption }: { columns: readonly Column[]; rows: readonly Record<string, ReactNode>[]; empty: string; caption: string }) {
  if (rows.length === 0) return <p className="empty">{empty}</p>;
  return <div className="tbl-wrap"><table className="tbl"><caption className="sr-only">{caption}</caption>
    <thead><tr>{columns.map(column => <th key={column.key} scope="col" className={column.numeric ? 'num' : undefined} style={column.width ? { width: column.width } : undefined}>{column.label}</th>)}</tr></thead>
    <tbody>{rows.map((row, index) => <tr key={index}>{columns.map(column => <td key={column.key} className={[column.numeric ? 'num' : '', column.wrap ? 'wrap' : '', column.mono ? 'mono' : ''].filter(Boolean).join(' ') || undefined}>{row[column.key]}</td>)}</tr>)}</tbody>
  </table></div>;
}

export function Status({ kind, children }: { kind: 'live' | 'done' | 'off' | 'error' | 'none'; children: ReactNode }) {
  return <span className="st"><span className={`dot${kind === 'none' ? '' : ` ${kind}`}`} />{children}</span>;
}

export function StateNotice({ state, message, label }: { state: 'empty' | 'unconfigured' | 'error'; message: string; label?: string }) {
  const eyebrow = label ?? (state === 'error' ? 'Ledger unavailable' : state === 'unconfigured' ? 'Not connected' : 'Nothing indexed yet');
  return <div className={`notice${state === 'error' ? ' error' : ''}`} role="status"><span className="lbl">{eyebrow}</span><p>{message}</p></div>;
}

export function Disclosures({ items }: { items: readonly string[] }) {
  return <div className="disclosures" aria-label="Disclosures">{items.map((item, index) => <div className="d" key={item}><span className="n">Disclosure {String(index + 1).padStart(2, '0')}</span>{item}</div>)}</div>;
}

export function SourceTags({ play, pot }: { play: string; pot: string }) {
  return <div className="sources"><span className="tag fill">{play}</span><span className="tag">{pot}</span></div>;
}

export function Terms({ rows }: { rows: readonly Readonly<{ term: string; value: string; state: string }>[] }) {
  return <div className="terms">{rows.map(row => <div className="r" key={row.term}><span>{row.term}</span><span className="v">{row.value}</span><span className={`s${/frozen|decided/i.test(row.state) ? ' f' : ''}`}>{row.state}</span></div>)}</div>;
}

export function Charter({ stub, kicker, title, sub, facts }: { stub: string; kicker: string; title: string; sub: string; facts: readonly Readonly<{ label: string; value: string }>[] }) {
  return <div className="charter"><div className="stub"><span>{stub}</span></div><div className="lbl">{kicker}</div><h4>{title}<small>{sub}</small></h4>
    <div className="grid">{facts.map(fact => <div key={fact.label}><div className="lbl">{fact.label}</div><div className="v">{fact.value}</div></div>)}</div>
  </div>;
}
