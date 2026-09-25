# Playpot 3D flight preview

An isolated interactive study at `/preview/drum-3d`, following the approved C route: real three-dimensional tickets fly from the preview controls into a three-dimensional raffle drum, then tumble and settle.

## Delivery plan

1. Build the drum, frame, base, entry hatch, ticket geometry and brand material.
2. Connect a replayable 1 / 10 / 25 ticket flight to a lightweight collision scene.
3. Verify containment, replay/reset, pause, camera controls, mobile layout and quality tiers.
4. After visual review, separately agree on the production purchase-success event, layout timing and ticket-density semantics before homepage integration.

The preview uses local in-memory animation state. It has no payment, wallet, purchase store or draw connection. The displayed prize is illustrative. The 176 background tickets are a visual composition, not the real round's ticket count. Each replay starts with the same background population and allows at most 25 additional bodies.

## Implementation

- `preview.tsx`: branded page, quantity presets, flight controls, pause/reset and quality selection. Dynamically imports the scene after mounting.
- `scene.ts`: Three.js procedural geometry, brand artwork sampling, instanced tickets, orbit limits, progressive rendering and disposal.
- `flight-path.ts`: the original direct cubic toss from the button into the top opening, with small per-ticket offsets.
- `physics.ts`: Rapier hollow chamber, entry aperture, ticket bodies and a final oriented-support containment constraint for thin tickets.
- `drum-motion.ts`: bounded four-second, two-turn motion with cosine acceleration/deceleration and an exact upright finish.
- `decorations.ts`: thin curved paper with lit printing, one floating ticket, a sheet leaning against the base, four grounded folded/curled scraps, and a resin die with carved pips and a bounded decorative tumble.
- `preview.css`: independently scoped typography/layout and responsive scene placement.

The chamber uses transparent reflective surfaces for clean visibility through several nested walls. It does not perform path tracing or physically accurate multi-layer glass refraction. Paper collision is approximated using rigid cuboids with thin separation; it does not simulate soft paper deformation. Existing `step-tickets.png` supplies the original p emblem through shader sampling; the artwork file is unchanged.

## Interaction and rendering

- `fly(quantity, sourceRect)` accepts 1–25 tickets. Rejects a second flight while one is active. Flight follows a 3D curve through the hatch before Rapier takes over.
- Click the drum or crank, or activate its projected button with Enter/Space, to turn it twice in four seconds. The base, supports and central axle stay fixed. Shell, hatch, seams, rim bolts and eccentric crank rotate together. A kinematic compound shell and three shallow matching ribs carry the existing ticket bodies upward and let them fall. No ticket is selected, added or removed by this gesture.
- Flight and drum rotation are mutually exclusive. The physical entry gate closes for a turn; an active turn ignores extra clicks and stops with the hatch at the top. Reset cancels it, and pause freezes its elapsed time. With reduced motion, clicking the drum gives a text response without movement.
- Pause freezes flights, physics, hatch and decorative motion. Camera controls still work.
- Reset cancels the current demonstration and restores the initial view and body population. It does not reset application data.
- Reduced motion disables continuous movement and completes explicit ticket previews without the flying/spinning sequence.
- A single canvas and shared instanced ticket geometry keep rendering bounded. Auto quality reduces pixel density and disables dynamic shadows on narrow screens or consistently slow frame delivery.
- Offscreen and hidden tabs stop scheduled frames. Resize, texture, geometry, physics, context listeners and animation frames are disposed on unmount.
- Pointer dragging adjusts the camera within limits; vertical touch scrolling is retained. A focused canvas supports arrow keys and Home.

## Validation

Run `pnpm exec tsx --test tests/drum-3d-physics.test.mjs`, `pnpm exec tsc --noEmit --incremental false`, and ESLint for the new directories. Physics tests exercise settled containment, 25 sequential drops, bounded body capacity and reset cleanup. Browser checks cover the actual user-facing demonstration separately.

Full homepage integration and remote deployment are outside this first sample. The existing homepage and its purchase behavior are unchanged.

## Drum interaction validation

`pnpm exec tsx --test tests/drum-3d-motion.test.mjs tests/drum-3d-physics.test.mjs tests/drum-3d-decorations.test.mjs` passes seven tests. These cover exact two-turn completion at several time steps, replay/reset, physical paper lifting, gate/rotation exclusion, body identity and containment, existing ticket entry and dice behavior. TypeScript, scoped ESLint and the full production build pass. The build retains existing wallet dependency and environment warnings outside this preview.

Chrome checks cover pointer/Enter activation, pausing mid-turn and resuming, drag without spinning, simultaneous die play, reset mid-turn, 25-ticket flight followed by a turn with 201 bodies retained, and the 390-pixel layout in automatic light quality. Browser resizing is a responsive simulation; actual touch hardware and system reduced-motion switching remain separate checks.

## Paper and dice refinement

The decorative tickets use thin geometry and lit printing that follows their curved, morphing paper surface. Following the latest approved direction, one ticket remains in the air and one leans against the front-left of the base. Pointer proximity affects the airborne ticket; ticket flights, drum turns and die clicks produce short decorative responses. These two props never join the ticket count. The tickets inside the drum still use rigid-body approximations.

The die has recessed geometry on all six sides. Its 1.32-second tumble alternates between two nearby resting positions and returns to the same orientation; it produces no random result or purchase/draw event. The resting height follows the rotated rounded-box support so it never passes through the floor. Its contact shadow follows the lift.

A projected semantic button follows the die and has a minimum 44-pixel target, keyboard activation and a visible focus ring. A drag beyond 7 pixels moves the camera and suppresses the click. Repeated clicks during a roll are ignored; pause freezes it and reset cancels it. With reduced motion, activation provides an accessible text response without a tumble.

Validation: `pnpm exec tsx --test tests/drum-3d-decorations.test.mjs tests/drum-3d-physics.test.mjs`. Five tests cover recessed pips on hidden faces, actual mesh/floor separation over successive rolls, click gating, pause/reset, reduced-motion freezing and the existing 25-ticket physics path. Browser checks additionally cover Enter activation, drag without rolling, pause/resume, concurrent ticket flight, and mobile layout. Real touch hardware and the browser's system-level reduced-motion preference remain to be checked separately.

## Paper, flight and mobile polish

The chamber and flying tickets now use a thin, gently curved grid instead of flat extrusions and separate logo planes. Ink is part of the lit paper material on both faces; separate edge vertices provide a warm, unprinted paper edge. Deterministic color variation and subtle procedural grain soften the pile without extra texture downloads. The curve fits the existing collision thickness; the simulation remains rigid-body based. The decorative airborne paper keeps its larger independent bend and sway.

Flight uses the original direct toss, restored at the user’s request. It starts at the original button location and uses the original control points, 1.8-second base flight duration and stagger. It no longer routes around the title. Tickets gradually align with their landing orientation. Active routes update on view/size changes. Temporary dimensions below two pixels are ignored so a hidden or transitional canvas cannot move the camera beyond its far plane.

Mobile copy now participates in normal grid flow, followed by a scene row, controls and tools. This replaces the fixed 1030-pixel hero. At the checked 390-pixel width, the drum appears about 90 pixels earlier and the flight button about 120 pixels earlier. All copy and the simulated-prize label remain present. Automatic light quality uses 77 draw calls in the checked idle scene, versus 80 previously; the checked desktop uses 101 versus 104.

Latest validation: ten relevant tests pass. Paper/flight checks cover printable front/back normals, curvature inside the collision envelope, and the restored direct route’s start, finite positions, approach from above and final opening position at 320/390/820/1470 widths and three camera yaws. The new roof-release regression runs four successive two-turn cycles with 201 bodies, checking that roof tickets have fallen within 1.5 seconds of stopping, containment holds and body identities are unchanged. Scoped ESLint, TypeScript and the full build pass with the previously documented project warnings. Browser review covers 320/390/820 layouts, mobile and desktop mid-flight screenshots, pause through temporary resizing, all 25 arrivals, and a subsequent two-turn spin retaining 201 ticket bodies.


## Roof-release correction

The previous rectangular ribs left a narrow pocket against the chamber wall, which could trap tickets after rotation. Contact inspection confirmed opposing wall/rib forces on the stalled upper tickets; they were not asleep. The ribs now have round profiles that overlap the shell, with matching rendered geometry, and lower glass/end-cap contact friction. There is no forced downward reset, body deletion or replacement. The two-turn timing is unchanged. Baseline repeated runs retained 10–13 upper tickets long after stopping; corrected background-pile runs cleared that region within about one second. The full 201-ticket regression uses a 1.5-second settling allowance.

## Grounded prop refinement

The approved prop direction is implemented in `decorations.ts`. The die is 0.69 units wide (9.2% smaller), with tighter 0.075-unit rounded corners, a muted lime resin material, broader matte reflections, and carved pips on every face. Its short tumble stays beside the base at x=2.5 and alternates between z=0.1 and z=0.6; actual mesh vertices clear both the floor and base throughout four tested rolls. A narrower contact shadow follows its lift, including in light quality.

One green ticket remains airborne with a gentle mixed-period sway. Its orientation partly follows the permitted camera yaw to keep its printed face readable. The cream ticket leans against the front-left of the base; its floor and base contacts are calculated from its mesh, and its response bends only the sheet interior. Four thin scraps replace the ten floating rectangles: two have folds and two have a curled end. They use the same scene lighting, matte paper surfaces and individual contact shadows. Ground props have no continuous idle motion. Flight, drum and dice interactions trigger a brief flex which fully returns to rest within 2.4 seconds. Pause freezes deformation and reduced motion suppresses it.

Desktop view controls and the interaction hint occupy a row below the canvas so neither rolling endpoint nor the side views overlap the buttons. Mobile retains the established copy/scene/controls flow.

Eleven relevant tests pass, including a new actual-vertex check for floor/base contact during flexing, return to a completely stationary pose, pause and reduced-motion behavior. The existing direct-flight and repeated roof-release regressions remain green. Browser review also checks desktop and phone layouts, keyboard dice activation, concurrent dice/flight play, all 25 arrivals, and a paused/resumed two-turn cycle retaining all 201 ticket bodies. Dynamic-shadow quality renders 104 calls and mobile light quality 76 in the checked idle scene. These are draw-call counts, not frame-rate guarantees. Real touch hardware still requires separate testing.


## Color alignment and standalone handoff

The page background, typography accent and brand green are aligned with the original homepage. The 3D scene uses NeutralToneMapping at exposure 0.86, with neutralized lighting and calibrated paper/die base colors in `palette.ts`. The paper and die retain their matte surfaces. This is visual color alignment, not a pixel-identical reproduction of the static render.

A separately runnable, built static site and editable standalone source are delivered in the sibling `Playpot-3D-交付包` folder, with Chinese integration documentation, asset licensing, screenshots and an iframe example. Its standalone source replaces Next-specific link/image components and packages relative asset URLs while retaining the same scene/physics behavior.


## Homepage integration

The scene now also runs in the homepage hero (`src/components/playpot/hero-drum.tsx`, mounted by `site.tsx`), replacing the still `hero-drum-refined.png` once it is ready. The files in this directory are the delivered `nextjs-original` sources with two adaptations:

- `scene.ts` accepts an optional `flightSource` callback. The homepage launch button is the purchase strip's submit button, which is not a `.dp-fly` sibling of the host; the preview page still uses the `.dp-fly` lookup.
- The styles for DOM the scene creates itself (projected drum/dice buttons, hints, live regions) moved from `preview.css` into `scene.css`, so the homepage can mount the scene without the preview page layout. `preview.tsx` imports both files.

Homepage behaviour:

- A small "Setting the scene…" note stands in until `onReady`. When the runtime cannot start (chunk failure, no WebGL, missing ticket artwork, or a data-saver preference) the hero keeps its copy and the scene area stays empty; the former still artwork is no longer used on the homepage (decided 2026-09-13). The scene chunk is loaded dynamically after hydration and is not part of the homepage's initial JavaScript.
- After a confirmed demo entry on `/`, the tickets fly from the "Get tickets" button into the drum and the entry is confirmed by a toast plus a status line in the purchase strip (ticket range, link to `/activity`). If the scene is not ready, is mid-flight or is turning, the existing confirmation dialog opens instead. `/play` keeps the dialog: there is no drum on that page.
- Flights show at most `MAX_FLIGHT` (25) tickets; larger entries fly 25 while the recorded entry keeps its real quantity. The 176-ticket background pile is reset on every flight, as documented above; it is not a live pool count.
- Reduced motion follows the system preference. Pause, reset-view and quality controls remain on `/preview/drum-3d`; the homepage relies on automatic quality.
- Layout: desktop keeps a 740 px host (790 px at wide viewports in the preview; here the hero height is fixed by the copy), positioned so the drum matches the still artwork's place; mobile uses the delivery's 375:350 scene row in normal flow, above the purchase strip.

Checks for this integration: `tests/drum-3d-*.test.mjs` (the delivered 11 tests), `pnpm test`, `tsc`, ESLint and `next build`, plus a headless Chromium pass over `/` at 1440/1200/900/390/320 (no horizontal overflow, purchase flight to landing, fallback with the scene chunk blocked) and `/preview/drum-3d`. Software WebGL in that environment runs at about 2 frames per second, so the flight there takes minutes; the delivery's own Chrome check records about four seconds on a GPU.
