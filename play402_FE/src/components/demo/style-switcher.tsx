import { SITE_STYLES, type SiteStyle } from "@/lib/demo/appearance";

export function StyleSwitcher({ value, onChange }: { value: SiteStyle; onChange: (style: SiteStyle) => void }) {
  return <aside className="design-switcher" aria-label="Website design preview">
    <div className="site-width design-switcher-inner">
      <span className="design-label">DESIGN PREVIEW</span>
      <div className="design-options" role="group" aria-label="Website style">
        {SITE_STYLES.map((style) => <button key={style.id} type="button" aria-pressed={value === style.id}
          title={`${style.name} · ${style.description}`} onClick={() => onChange(style.id)}>
          <span className={`style-swatch swatch-${style.id}`} aria-hidden="true" />
          <span>{style.label}<small>{style.name}</small></span>
        </button>)}
      </div>
      <label className="design-mobile-select">
        <span>Website style</span>
        <select aria-label="Select website style" value={value} onChange={(event) => {
          const selected = SITE_STYLES.find((style) => style.id === event.target.value);
          if (selected) onChange(selected.id);
        }}>
          {SITE_STYLES.map((style) => <option key={style.id} value={style.id}>{style.label} · {style.name}</option>)}
        </select>
      </label>
      <span className="design-hint">Switch the look. Keep your progress.</span>
    </div>
  </aside>;
}
