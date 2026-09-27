/** The chosen PlayPot mark is the original outline image, displayed without altering its artwork. */
export function BrandMark({ width, height }: { width: number; height: number }) {
  return <i
    aria-hidden="true"
    style={{
      display: 'inline-block',
      flex: 'none',
      width,
      height,
      backgroundImage: "url('/playpot/logo.png')",
      backgroundPosition: 'center',
      backgroundRepeat: 'no-repeat',
      backgroundSize: '165% auto',
    }}
  />;
}
