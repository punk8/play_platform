import type { Metadata } from 'next';
import { whitepaper } from '@/content/whitepaper';
import { Arrow, SiteShell } from '@/components/public/site-shell';
import { BrandMark } from '@/components/site/brand-mark';
import { WHITEPAPER_PDF } from '@/lib/public-site';

export const metadata: Metadata = { title: 'Whitepaper — Playpot', description: 'The PlayPot Kingdom whitepaper explains shared reserves, POT, Real + Fair Proof of Liquidity, and participation in the ecosystem.' };

function WhitepaperParagraph({ text }: { text: string }) {
  const newline = text.indexOf('\n');
  const firstLine = newline < 0 ? '' : text.slice(0, newline);
  const hasHeading = firstLine.length > 0 && firstLine.length < 70 && /[A-Z]/.test(firstLine) && firstLine === firstLine.toUpperCase();
  const body = hasHeading ? text.slice(newline + 1) : text;

  return <>
    {hasHeading && <h3>{firstLine}</h3>}
    <p>{body.split(/(https?:\/\/[^\s]+)/g).map((part, index) => /^https?:\/\//.test(part)
      ? <a key={index} href={part} target="_blank" rel="noreferrer">{part}</a>
      : part)}</p>
  </>;
}

export default function WhitepaperPage() {
  return <SiteShell current="whitepaper"><section className="public-page-intro whitepaper-intro"><p className="public-eyebrow">{whitepaper.edition}</p><h1>{whitepaper.title}</h1><p>{whitepaper.subtitle}</p><a className="public-button gold" href={WHITEPAPER_PDF} download>Download the PDF <Arrow diagonal /></a></section><div className="whitepaper-layout"><aside className="whitepaper-contents"><p className="public-eyebrow">CONTENTS</p><nav aria-label="Whitepaper chapters">{whitepaper.sections.map((section, index) => <a key={section.id} href={`#${section.id}`}><span>{String(index + 1).padStart(2, '0')}</span>{section.title}</a>)}</nav><a className="public-text-link" href={WHITEPAPER_PDF} download>Keep a copy <Arrow diagonal /></a></aside><article className="whitepaper-document"><header className="document-preface"><BrandMark width={37} height={42} /><p className="public-eyebrow">A NOTE TO THE READER</p><p>{whitepaper.introduction}</p></header>{whitepaper.sections.map(section => <section className="whitepaper-chapter" key={section.id} id={section.id}><p className="public-eyebrow">{section.eyebrow}</p><h2>{section.title}</h2>{section.paragraphs.map((paragraph, paragraphIndex) => <WhitepaperParagraph key={paragraphIndex} text={paragraph} />)}</section>)}<div className="document-end"><span aria-hidden="true">✦</span><p>The next chapter is built together.</p></div></article></div></SiteShell>;
}
